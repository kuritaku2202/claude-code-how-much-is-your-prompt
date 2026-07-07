// API 従量課金の公称単価 (USD / 100万トークン)。
// キャッシュ書込は入力単価の 1.25倍(5分TTL) / 2倍(1時間TTL)、キャッシュ読込は 0.1倍。
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

function per(input: number, output: number): Rates {
  return {
    input,
    output,
    cacheRead: input * 0.1,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2,
  };
}

// 上から順にモデルID部分一致で判定する
const TABLE: Array<[RegExp, Rates]> = [
  [/fable|mythos/i, per(10, 50)],
  [/opus/i, per(5, 25)],
  [/sonnet/i, per(3, 15)],
  [/haiku-4|4-5-haiku/i, per(1, 5)],
  [/haiku/i, per(0.8, 4)],
];

export function ratesFor(model: string): Rates | undefined {
  for (const [re, rates] of TABLE) {
    if (re.test(model)) {
      return rates;
    }
  }
  return undefined;
}
