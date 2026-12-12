const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;
const BIN_COUNT = 12;

export function buildSolChartUrl(history, provider) {
  const end = history.at(-1)?.time;
  if (!Number.isFinite(end) || !['bybit', 'kraken'].includes(provider)) return null;

  const candles = new Map(history.slice(-BIN_COUNT).map((candle) => [candle.time, candle]));
  const labels = [];
  const prices = [];
  const volumes = [];
  for (let bin = BIN_COUNT - 1; bin >= 0; bin--) {
    const time = end - bin * QUARTER;
    labels.push(new Date(time).toISOString().slice(11, 16));
    const { close, turnover } = candles.get(time) || {};
    prices.push(Number.isFinite(close) && close > 0 ? Number(close.toFixed(2)) : null);
    volumes.push(Number.isFinite(turnover) && turnover >= 0 ? Number((turnover / 1000).toFixed(1)) : null);
  }
  if (volumes.filter(Number.isFinite).length < BIN_COUNT / 2 || prices.filter(Number.isFinite).length < 2) {
    return null;
  }

  const unit = provider === 'bybit' ? 'USDT' : 'USD';
  const green = '#40edc3';
  const purple = '#ac86ff';
  const chart = {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'SOL/' + unit, data: prices, borderColor: green, backgroundColor: green, borderWidth: 4 },
        { type: 'bar', label: 'Оборот, тыс. ' + unit, data: volumes, yAxisID: 'y1', backgroundColor: purple, borderRadius: 6 }
      ]
    },
    options: {
      color: '#f9fafb',
      font: { size: 18 },
      plugins: { legend: { labels: { padding: 18, font: { size: 22, weight: 'bold' } } } },
      scales: {
        x: { grid: { display: false }, title: { display: true, text: '15 мин · UTC' } },
        y: { ticks: { color: green, maxTicksLimit: 7 }, grid: { color: '#374151' } },
        y1: {
          position: 'right',
          beginAtZero: true,
          suggestedMax: Math.ceil(Math.max(...volumes) * 2),
          ticks: { color: purple, maxTicksLimit: 7 },
          grid: { display: false }
        }
      }
    }
  };
  const url = new URL('https://quickchart.io/chart');
  url.search = new URLSearchParams({
    width: '1024', height: '512', devicePixelRatio: '1', version: '4',
    format: 'png', backgroundColor: '#111827', c: JSON.stringify(chart)
  });
  return url.toString();
}
