import * as fs from "fs";
import * as path from "path";
import { ratesFor } from "./pricing";

// ~/.claude/projects/*/*.jsonl を解析してコストを集計する。
// 1行 = 1イベント。assistant 行の message.usage にトークン数が入っている。
// 同一応答がストリーミング更新で複数行書かれるため requestId + message.id で重複排除する。

export interface TokenSums {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CostEvent {
  key: string; // dedup key
  ts: number; // epoch ms
  model: string;
  costUSD: number;
  tokens: TokenSums;
  promptId: string | null;
}

export interface TurnInfo {
  promptId: string;
  promptText: string;
  startTs: number;
  costUSD: number;
  tokens: TokenSums;
}

export interface SessionData {
  sessionId: string;
  filePath: string;
  firstTs: number;
  lastTs: number;
  totalUSD: number;
  tokens: TokenSums;
  models: string[];
  turns: TurnInfo[];
  firstPrompt: string;
  unknownModels: string[];
}

export interface DayBucket {
  date: string; // YYYY-MM-DD (ローカル時刻)
  costUSD: number;
  tokens: TokenSums;
}

export interface Aggregate {
  todayUSD: number;
  last7dUSD: number;
  last30dUSD: number;
  totalUSD: number;
  days: DayBucket[]; // 直近30日ぶん、日付昇順
  byProject: Array<{ name: string; costUSD: number }>; // 直近30日
  byModel: Array<{ model: string; costUSD: number }>; // 直近30日
  unknownModels: string[];
  scannedFiles: number;
}

function emptyTokens(): TokenSums {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTokens(a: TokenSums, b: TokenSums): void {
  a.input += b.input;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
}

export function totalTokens(t: TokenSums): number {
  return t.input + t.output + t.cacheRead + t.cacheWrite;
}

function localDateStr(ts: number): string {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

// assistant 行1件をコストイベントに変換する。料金表にないモデルはコスト0で計上し、モデル名を返す。
function toEvent(entry: any, promptId: string | null): { ev: CostEvent | null; unknownModel: string | null } {
  const msg = entry.message;
  const usage = msg?.usage;
  if (!usage) {
    return { ev: null, unknownModel: null };
  }
  const model: string = msg.model ?? "";
  if (!model || model === "<synthetic>") {
    return { ev: null, unknownModel: null };
  }
  const inTok = usage.input_tokens ?? 0;
  const outTok = usage.output_tokens ?? 0;
  const crTok = usage.cache_read_input_tokens ?? 0;
  const cwTok = usage.cache_creation_input_tokens ?? 0;
  const rates = ratesFor(model);
  let costUSD = 0;
  if (rates) {
    let cacheWriteUSD: number;
    const cc = usage.cache_creation;
    if (cc && (cc.ephemeral_5m_input_tokens != null || cc.ephemeral_1h_input_tokens != null)) {
      cacheWriteUSD =
        ((cc.ephemeral_5m_input_tokens ?? 0) * rates.cacheWrite5m +
          (cc.ephemeral_1h_input_tokens ?? 0) * rates.cacheWrite1h) /
        1e6;
    } else {
      cacheWriteUSD = (cwTok * rates.cacheWrite5m) / 1e6;
    }
    costUSD =
      (inTok * rates.input + outTok * rates.output + crTok * rates.cacheRead) / 1e6 + cacheWriteUSD;
  }
  const ts = entry.timestamp ? Date.parse(entry.timestamp) : Date.now();
  const key = `${entry.requestId ?? ""}:${msg.id ?? entry.uuid ?? ""}`;
  return {
    ev: {
      key,
      ts,
      model,
      costUSD,
      tokens: { input: inTok, output: outTok, cacheRead: crTok, cacheWrite: cwTok },
      promptId,
    },
    unknownModel: rates ? null : model,
  };
}

// ユーザーの実プロンプト行か(ツール結果やメタ行ではないか)
function isRealPrompt(entry: any): boolean {
  if (entry.type !== "user" || entry.isMeta || entry.toolUseResult) {
    return false;
  }
  const content = entry.message?.content;
  if (typeof content === "string") {
    return true;
  }
  if (Array.isArray(content)) {
    return content.some((c: any) => c?.type === "text");
  }
  return false;
}

function promptTextOf(entry: any): string {
  const content = entry.message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const block = content.find((c: any) => c?.type === "text");
    text = block?.text ?? "";
  }
  return text.replace(/\s+/g, " ").trim();
}

export interface ParsedFile {
  events: CostEvent[];
  turns: TurnInfo[]; // ファイル内の出現順
  firstPrompt: string;
  unknownModels: Set<string>;
}

export function parseFile(filePath: string): ParsedFile {
  const events = new Map<string, CostEvent>();
  const turnsByPrompt = new Map<string, TurnInfo>();
  const turnOrder: string[] = [];
  const unknownModels = new Set<string>();
  let firstPrompt = "";
  let currentPromptId: string | null = null;

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return { events: [], turns: [], firstPrompt: "", unknownModels };
  }

  for (const line of raw.split("\n")) {
    if (!line) {
      continue;
    }
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRealPrompt(entry)) {
      const promptId = entry.promptId ?? entry.uuid ?? String(turnOrder.length);
      currentPromptId = promptId;
      if (!turnsByPrompt.has(promptId)) {
        const text = promptTextOf(entry);
        turnsByPrompt.set(promptId, {
          promptId,
          promptText: text,
          startTs: entry.timestamp ? Date.parse(entry.timestamp) : 0,
          costUSD: 0,
          tokens: emptyTokens(),
        });
        turnOrder.push(promptId);
        if (!firstPrompt && text && !text.startsWith("<")) {
          firstPrompt = text;
        }
      }
    } else if (entry.type === "assistant") {
      const { ev, unknownModel } = toEvent(entry, currentPromptId);
      if (unknownModel) {
        unknownModels.add(unknownModel);
      }
      if (ev) {
        events.set(ev.key, ev); // 後勝ち: 同一応答の最終状態を採用
      }
    }
  }

  // 重複排除後にターンへ集計する
  for (const ev of events.values()) {
    if (ev.promptId && turnsByPrompt.has(ev.promptId)) {
      const turn = turnsByPrompt.get(ev.promptId)!;
      turn.costUSD += ev.costUSD;
      addTokens(turn.tokens, ev.tokens);
    }
  }

  return {
    events: [...events.values()],
    turns: turnOrder.map((id) => turnsByPrompt.get(id)!),
    firstPrompt,
    unknownModels,
  };
}

export function toSessionData(filePath: string, parsed: ParsedFile): SessionData {
  const tokens = emptyTokens();
  let totalUSD = 0;
  let firstTs = Number.MAX_SAFE_INTEGER;
  let lastTs = 0;
  const models = new Set<string>();
  for (const ev of parsed.events) {
    totalUSD += ev.costUSD;
    addTokens(tokens, ev.tokens);
    models.add(ev.model);
    firstTs = Math.min(firstTs, ev.ts);
    lastTs = Math.max(lastTs, ev.ts);
  }
  return {
    sessionId: path.basename(filePath, ".jsonl"),
    filePath,
    firstTs: firstTs === Number.MAX_SAFE_INTEGER ? 0 : firstTs,
    lastTs,
    totalUSD,
    tokens,
    models: [...models],
    turns: parsed.turns,
    firstPrompt: parsed.firstPrompt,
    unknownModels: [...parsed.unknownModels],
  };
}

interface FileCache {
  mtimeMs: number;
  size: number;
  events: CostEvent[];
  unknownModels: string[];
}

// 全プロジェクト横断の集計エンジン。ファイルの mtime/size が変わったものだけ再解析する。
export class UsageEngine {
  private cache = new Map<string, FileCache>();

  constructor(private projectsDir: string) {}

  // 変更のあったファイルだけ再解析して全イベントを返す
  scanAll(): { events: CostEvent[]; fileProjects: Map<string, string>; unknownModels: Set<string>; scannedFiles: number } {
    const fileProjects = new Map<string, string>(); // filePath -> project dir name
    const unknownModels = new Set<string>();
    let files: Array<{ file: string; project: string }> = [];
    try {
      for (const dir of fs.readdirSync(this.projectsDir)) {
        const dirPath = path.join(this.projectsDir, dir);
        let names: string[];
        try {
          names = fs.readdirSync(dirPath);
        } catch {
          continue;
        }
        for (const name of names) {
          if (name.endsWith(".jsonl")) {
            files.push({ file: path.join(dirPath, name), project: dir });
          }
        }
      }
    } catch {
      // projects ディレクトリが無い場合は空のまま
    }

    const seen = new Set<string>();
    for (const { file, project } of files) {
      seen.add(file);
      fileProjects.set(file, project);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const cached = this.cache.get(file);
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        const parsed = parseFile(file);
        this.cache.set(file, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          events: parsed.events,
          unknownModels: [...parsed.unknownModels],
        });
      }
    }
    // 消えたファイルをキャッシュから除去
    for (const key of [...this.cache.keys()]) {
      if (!seen.has(key)) {
        this.cache.delete(key);
      }
    }

    const events: CostEvent[] = [];
    for (const [file, cached] of this.cache) {
      for (const ev of cached.events) {
        events.push({ ...ev, key: ev.key, promptId: ev.promptId });
        // プロジェクト名はイベントに埋めず、呼び出し側で fileProjects を使う想定だが
        // 集計簡略化のため key にファイルを持たせず、ここで project を付与する
        (events[events.length - 1] as any).project = fileProjects.get(file) ?? "";
      }
      for (const m of cached.unknownModels) {
        unknownModels.add(m);
      }
    }
    return { events, fileProjects, unknownModels, scannedFiles: this.cache.size };
  }

  aggregate(): Aggregate {
    const { events, unknownModels, scannedFiles } = this.scanAll();

    // セッション再開時に履歴が新ファイルへ複製されることがあるため、全体でも重複排除する(先勝ち)
    const globalSeen = new Map<string, CostEvent>();
    for (const ev of events) {
      const prev = globalSeen.get(ev.key);
      if (!prev || ev.ts < prev.ts) {
        globalSeen.set(ev.key, ev);
      }
    }

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const today = localDateStr(now);
    const cut7 = now - 7 * dayMs;
    const cut30 = now - 30 * dayMs;

    const dayMap = new Map<string, DayBucket>();
    const projMap = new Map<string, number>();
    const modelMap = new Map<string, number>();
    let todayUSD = 0;
    let last7dUSD = 0;
    let last30dUSD = 0;
    let totalUSD = 0;

    for (const ev of globalSeen.values()) {
      totalUSD += ev.costUSD;
      const date = localDateStr(ev.ts);
      if (date === today) {
        todayUSD += ev.costUSD;
      }
      if (ev.ts >= cut7) {
        last7dUSD += ev.costUSD;
      }
      if (ev.ts >= cut30) {
        last30dUSD += ev.costUSD;
        let bucket = dayMap.get(date);
        if (!bucket) {
          bucket = { date, costUSD: 0, tokens: emptyTokens() };
          dayMap.set(date, bucket);
        }
        bucket.costUSD += ev.costUSD;
        addTokens(bucket.tokens, ev.tokens);
        const project = (ev as any).project ?? "";
        projMap.set(project, (projMap.get(project) ?? 0) + ev.costUSD);
        modelMap.set(ev.model, (modelMap.get(ev.model) ?? 0) + ev.costUSD);
      }
    }

    return {
      todayUSD,
      last7dUSD,
      last30dUSD,
      totalUSD,
      days: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
      byProject: [...projMap.entries()]
        .map(([name, costUSD]) => ({ name, costUSD }))
        .sort((a, b) => b.costUSD - a.costUSD),
      byModel: [...modelMap.entries()]
        .map(([model, costUSD]) => ({ model, costUSD }))
        .sort((a, b) => b.costUSD - a.costUSD),
      unknownModels: [...unknownModels],
      scannedFiles,
    };
  }
}

// ワークスペースパス → プロジェクトディレクトリ名 (Claude Code は非英数字を '-' に置換する)
export function encodeProjectDir(workspacePath: string): string {
  return workspacePath.replace(/[^a-zA-Z0-9]/g, "-");
}

// ワークスペースに対応するセッションファイル一覧 (サブディレクトリ起動ぶんも含む)
export function sessionFilesForWorkspace(projectsDir: string, workspacePath: string): string[] {
  const encoded = encodeProjectDir(workspacePath);
  const result: string[] = [];
  try {
    for (const dir of fs.readdirSync(projectsDir)) {
      if (dir === encoded || dir.startsWith(encoded + "-")) {
        const dirPath = path.join(projectsDir, dir);
        for (const name of fs.readdirSync(dirPath)) {
          if (name.endsWith(".jsonl")) {
            result.push(path.join(dirPath, name));
          }
        }
      }
    }
  } catch {
    // ディレクトリなし
  }
  return result;
}
