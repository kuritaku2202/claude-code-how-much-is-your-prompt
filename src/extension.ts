import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  UsageEngine,
  SessionData,
  parseFile,
  toSessionData,
  sessionFilesForWorkspace,
  encodeProjectDir,
  totalTokens,
} from "./usage";
import { renderReportHtml, formatJPY, formatUSD, formatTokens } from "./report";

let statusBar: vscode.StatusBarItem;
let engine: UsageEngine;
let projectsDir: string;
let pinnedSessionFile: string | null = null; // null = 最新セッションに自動追従
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let watchers: fs.FSWatcher[] = [];
let reportPanel: vscode.WebviewPanel | undefined;
let cachedTodayUSD = 0;
let lastGlobalScan = 0;

function config() {
  return vscode.workspace.getConfiguration("tokenPriceChecker");
}

function usdJpyRate(): number {
  return config().get<number>("usdJpyRate") ?? 155;
}

function resolveProjectsDir(): string {
  const custom = config().get<string>("claudeDir") ?? "";
  const base = custom ? custom : path.join(os.homedir(), ".claude");
  return path.join(base, "projects");
}

function workspacePath(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// 現在表示すべきセッションファイルを決める (ピン留め > 最新更新)
function pickActiveSessionFile(): string | null {
  const ws = workspacePath();
  if (!ws) {
    return null;
  }
  const files = sessionFilesForWorkspace(projectsDir, ws);
  if (files.length === 0) {
    return null;
  }
  if (pinnedSessionFile && files.includes(pinnedSessionFile)) {
    return pinnedSessionFile;
  }
  let best: string | null = null;
  let bestMtime = -1;
  for (const f of files) {
    try {
      const m = fs.statSync(f).mtimeMs;
      if (m > bestMtime) {
        bestMtime = m;
        best = f;
      }
    } catch {
      // ignore
    }
  }
  return best;
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) {
    return "たった今";
  }
  if (min < 60) {
    return `${min}分前`;
  }
  const h = Math.floor(min / 60);
  if (h < 24) {
    return `${h}時間前`;
  }
  return `${Math.floor(h / 24)}日前`;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function updateStatusBar(): void {
  const rate = usdJpyRate();
  const file = pickActiveSessionFile();

  if (!file) {
    statusBar.text = "$(credit-card) Claude: -";
    statusBar.tooltip = new vscode.MarkdownString(
      `このワークスペースの Claude Code セッションが見つかりません\n\n今日の合計 (全プロジェクト): **${formatJPY(cachedTodayUSD, rate)}**\n\nクリックでメニューを開く`,
    );
    return;
  }

  const session = toSessionData(file, parseFile(file));
  const turnsWithCost = session.turns.filter((t) => t.costUSD > 0 || totalTokens(t.tokens) > 0);
  const lastTurn = turnsWithCost[turnsWithCost.length - 1];
  const turnUSD = lastTurn?.costUSD ?? 0;

  statusBar.text = `$(credit-card) ${formatJPY(turnUSD, rate)} | ${formatJPY(session.totalUSD, rate)}`;

  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**Claude Code コスト** (API換算 / $1=¥${rate})\n\n`);
  if (lastTurn) {
    md.appendMarkdown(`**直前のプロンプト**: ${formatJPY(turnUSD, rate)} (${formatUSD(turnUSD)})\n`);
    md.appendMarkdown(`&nbsp;&nbsp;「${truncate(lastTurn.promptText, 40)}」\n`);
    md.appendMarkdown(
      `&nbsp;&nbsp;入力 ${formatTokens(lastTurn.tokens.input)} / 出力 ${formatTokens(lastTurn.tokens.output)} / キャッシュ読 ${formatTokens(lastTurn.tokens.cacheRead)} / 書 ${formatTokens(lastTurn.tokens.cacheWrite)}\n\n`,
    );
  }
  md.appendMarkdown(`**セッション累計**: ${formatJPY(session.totalUSD, rate)} (${formatUSD(session.totalUSD)})\n`);
  md.appendMarkdown(`&nbsp;&nbsp;${session.turns.length} プロンプト / ${formatTokens(totalTokens(session.tokens))} tok / ${session.models.join(", ")}\n`);
  md.appendMarkdown(`&nbsp;&nbsp;「${truncate(session.firstPrompt, 40)}」 ${pinnedSessionFile ? "📌 固定中" : "(最新に自動追従)"}\n\n`);
  md.appendMarkdown(`**今日の合計 (全プロジェクト)**: ${formatJPY(cachedTodayUSD, rate)}\n\n`);
  md.appendMarkdown(`クリックでセッション切替・レポート表示`);
  statusBar.tooltip = md;
}

// 全体集計 (今日の合計 + レポート用)。重いのでステータスバー更新とは別に間引く
function refreshGlobal(): void {
  const agg = engine.aggregate();
  cachedTodayUSD = agg.todayUSD;
  lastGlobalScan = Date.now();
  if (reportPanel) {
    reportPanel.webview.html = renderReportHtml(agg, usdJpyRate());
  }
}

function scheduleRefresh(): void {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
  }
  refreshTimer = setTimeout(() => {
    try {
      if (Date.now() - lastGlobalScan > 30_000) {
        refreshGlobal();
      }
      updateStatusBar();
    } catch (e) {
      console.error("tokenPriceChecker refresh error", e);
    }
  }, 800);
}

function setupWatchers(): void {
  for (const w of watchers) {
    w.close();
  }
  watchers = [];
  const ws = workspacePath();
  if (!ws) {
    return;
  }
  const encoded = encodeProjectDir(ws);
  try {
    for (const dir of fs.readdirSync(projectsDir)) {
      if (dir === encoded || dir.startsWith(encoded + "-")) {
        try {
          const w = fs.watch(path.join(projectsDir, dir), () => scheduleRefresh());
          watchers.push(w);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // projects ディレクトリなし
  }
}

async function showMenu(): Promise<void> {
  const rate = usdJpyRate();
  const ws = workspacePath();
  const items: Array<vscode.QuickPickItem & { action?: () => void }> = [];

  items.push({
    label: "$(graph) 使用量レポートを開く",
    detail: "今日・過去7日・過去30日の合計、日別/プロジェクト別/モデル別の内訳",
    action: () => openReport(),
  });
  items.push({
    label: "$(refresh) 再スキャン",
    action: () => {
      lastGlobalScan = 0;
      scheduleRefresh();
    },
  });

  if (ws) {
    const files = sessionFilesForWorkspace(projectsDir, ws)
      .map((f) => {
        try {
          return { f, mtime: fs.statSync(f).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { f: string; mtime: number } => x !== null)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 10);

    if (files.length > 0) {
      items.push({ label: "セッション切替", kind: vscode.QuickPickItemKind.Separator });
      if (pinnedSessionFile) {
        items.push({
          label: "$(pin) 自動追従に戻す (最新セッションを表示)",
          action: () => {
            pinnedSessionFile = null;
            updateStatusBar();
          },
        });
      }
      const active = pickActiveSessionFile();
      for (const { f, mtime } of files) {
        const session = toSessionData(f, parseFile(f));
        const marker = f === active ? "$(check) " : "$(comment-discussion) ";
        items.push({
          label: `${marker}${formatJPY(session.totalUSD, rate)} — ${truncate(session.firstPrompt || "(プロンプトなし)", 35)}`,
          description: relativeTime(mtime),
          detail: `${session.turns.length} プロンプト / ${session.models.join(", ")}`,
          action: () => {
            pinnedSessionFile = f;
            updateStatusBar();
          },
        });
      }
    }
  }

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: "Claude Token Price Checker",
  });
  picked?.action?.();
}

function openReport(): void {
  if (reportPanel) {
    reportPanel.reveal();
  } else {
    reportPanel = vscode.window.createWebviewPanel(
      "tokenPriceCheckerReport",
      "Claude 使用量レポート",
      vscode.ViewColumn.One,
      { enableScripts: false },
    );
    reportPanel.onDidDispose(() => {
      reportPanel = undefined;
    });
  }
  const agg = engine.aggregate();
  cachedTodayUSD = agg.todayUSD;
  lastGlobalScan = Date.now();
  reportPanel.webview.html = renderReportHtml(agg, usdJpyRate());
}

export function activate(context: vscode.ExtensionContext): void {
  projectsDir = resolveProjectsDir();
  engine = new UsageEngine(projectsDir);

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "tokenPriceChecker.menu";
  statusBar.text = "$(credit-card) Claude: 読込中…";
  statusBar.show();
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    vscode.commands.registerCommand("tokenPriceChecker.menu", showMenu),
    vscode.commands.registerCommand("tokenPriceChecker.openReport", openReport),
    vscode.commands.registerCommand("tokenPriceChecker.refresh", () => {
      lastGlobalScan = 0;
      scheduleRefresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("tokenPriceChecker")) {
        projectsDir = resolveProjectsDir();
        engine = new UsageEngine(projectsDir);
        lastGlobalScan = 0;
        setupWatchers();
        scheduleRefresh();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      setupWatchers();
      scheduleRefresh();
    }),
  );

  setupWatchers();
  // 新しいセッションディレクトリの作成検知 + fs.watch の取りこぼし対策
  pollTimer = setInterval(() => {
    setupWatchers();
    scheduleRefresh();
  }, 60_000);
  context.subscriptions.push({ dispose: () => clearInterval(pollTimer) });

  // 初回スキャンは起動をブロックしないよう遅延実行
  setTimeout(() => {
    try {
      refreshGlobal();
      updateStatusBar();
    } catch (e) {
      console.error("tokenPriceChecker initial scan error", e);
      statusBar.text = "$(credit-card) Claude: エラー";
    }
  }, 500);
}

export function deactivate(): void {
  for (const w of watchers) {
    w.close();
  }
}
