import { Aggregate, totalTokens } from "./usage";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatJPY(usd: number, rate: number): string {
  const yen = usd * rate;
  if (yen >= 1000) {
    return "¥" + Math.round(yen).toLocaleString("ja-JP");
  }
  if (yen >= 10) {
    return "¥" + Math.round(yen);
  }
  return "¥" + yen.toFixed(1);
}

export function formatUSD(usd: number): string {
  if (usd >= 100) {
    return "$" + Math.round(usd).toLocaleString("en-US");
  }
  return "$" + usd.toFixed(2);
}

export function formatTokens(n: number): string {
  if (n >= 1e9) {
    return (n / 1e9).toFixed(1) + "B";
  }
  if (n >= 1e6) {
    return (n / 1e6).toFixed(1) + "M";
  }
  if (n >= 1e3) {
    return (n / 1e3).toFixed(1) + "K";
  }
  return String(n);
}

// プロジェクトディレクトリ名(パスの'-'置換形式)から末尾のフォルダ名らしき部分を取り出す
function projectLabel(dirName: string): string {
  const parts = dirName.split("-").filter(Boolean);
  return parts.slice(-2).join("-") || dirName;
}

export function renderReportHtml(agg: Aggregate, rate: number): string {
  const maxDay = Math.max(...agg.days.map((d) => d.costUSD), 0.0001);
  const daysDesc = [...agg.days].reverse();
  const dayRows = daysDesc
    .map((d) => {
      const pct = Math.max(1, Math.round((d.costUSD / maxDay) * 100));
      return `<tr>
        <td class="date">${esc(d.date)}</td>
        <td class="bar-cell"><div class="bar" style="width:${pct}%"></div></td>
        <td class="num">${formatJPY(d.costUSD, rate)}</td>
        <td class="num dim">${formatUSD(d.costUSD)}</td>
        <td class="num dim">${formatTokens(totalTokens(d.tokens))} tok</td>
      </tr>`;
    })
    .join("");

  const projRows = agg.byProject
    .slice(0, 10)
    .map(
      (p) => `<tr>
        <td title="${esc(p.name)}">${esc(projectLabel(p.name))}</td>
        <td class="num">${formatJPY(p.costUSD, rate)}</td>
      </tr>`,
    )
    .join("");

  const modelRows = agg.byModel
    .map(
      (m) => `<tr>
        <td>${esc(m.model)}</td>
        <td class="num">${formatJPY(m.costUSD, rate)}</td>
      </tr>`,
    )
    .join("");

  const unknownNote = agg.unknownModels.length
    ? `<p class="warn">⚠ 料金表にないモデルはコスト0で計上: ${esc(agg.unknownModels.join(", "))}</p>`
    : "";

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<style>
  body {
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    padding: 16px 24px;
    max-width: 860px;
  }
  h1 { font-size: 1.3em; }
  h2 { font-size: 1.05em; margin-top: 28px; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin: 16px 0; }
  .card {
    background: var(--vscode-editorWidget-background);
    border: 1px solid var(--vscode-panel-border);
    border-radius: 8px;
    padding: 12px 18px;
    min-width: 150px;
  }
  .card .label { font-size: 0.85em; opacity: 0.75; }
  .card .value { font-size: 1.6em; font-weight: 600; margin-top: 2px; }
  .card .sub { font-size: 0.8em; opacity: 0.6; }
  table { border-collapse: collapse; width: 100%; }
  td { padding: 3px 8px; font-size: 0.92em; }
  td.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  td.date { white-space: nowrap; }
  td.dim { opacity: 0.6; }
  .bar-cell { width: 45%; }
  .bar { height: 10px; border-radius: 3px; background: var(--vscode-charts-blue, #4c9aff); min-width: 2px; }
  .note { font-size: 0.8em; opacity: 0.6; margin-top: 24px; }
  .warn { font-size: 0.85em; color: var(--vscode-editorWarning-foreground, orange); }
  .cols { display: flex; gap: 40px; flex-wrap: wrap; }
  .cols > div { flex: 1; min-width: 260px; }
</style>
</head>
<body>
  <h1>Claude Code 使用量レポート</h1>
  <div class="cards">
    <div class="card">
      <div class="label">今日</div>
      <div class="value">${formatJPY(agg.todayUSD, rate)}</div>
      <div class="sub">${formatUSD(agg.todayUSD)}</div>
    </div>
    <div class="card">
      <div class="label">過去7日間</div>
      <div class="value">${formatJPY(agg.last7dUSD, rate)}</div>
      <div class="sub">${formatUSD(agg.last7dUSD)}</div>
    </div>
    <div class="card">
      <div class="label">過去30日間</div>
      <div class="value">${formatJPY(agg.last30dUSD, rate)}</div>
      <div class="sub">${formatUSD(agg.last30dUSD)}</div>
    </div>
    <div class="card">
      <div class="label">全期間 (ログ保存分)</div>
      <div class="value">${formatJPY(agg.totalUSD, rate)}</div>
      <div class="sub">${formatUSD(agg.totalUSD)}</div>
    </div>
  </div>
  ${unknownNote}

  <h2>日別 (過去30日)</h2>
  <table>${dayRows || "<tr><td>データなし</td></tr>"}</table>

  <div class="cols">
    <div>
      <h2>プロジェクト別 (過去30日)</h2>
      <table>${projRows || "<tr><td>データなし</td></tr>"}</table>
    </div>
    <div>
      <h2>モデル別 (過去30日)</h2>
      <table>${modelRows || "<tr><td>データなし</td></tr>"}</table>
    </div>
  </div>

  <p class="note">
    金額は API 従量課金に換算した参考値です (Pro/Max プランの実請求額ではありません)。
    換算レート: $1 = ¥${rate} (設定 tokenPriceChecker.usdJpyRate で変更可) /
    集計対象: ~/.claude/projects のローカルログ ${agg.scannedFiles} ファイル
  </p>
</body>
</html>`;
}
