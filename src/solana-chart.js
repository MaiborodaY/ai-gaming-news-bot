const MINUTE = 60_000;
const BIN_MINUTES = 15;
const BIN_COUNT = 12;

export function buildSolChartUrl(minutes, provider) {
  const end = minutes.at(-1)?.time;
  if (!Number.isFinite(end) || !['bybit', 'kraken'].includes(provider)) return null;

  const candles = new Map(minutes.map((candle) => [candle.time, candle]));
  const labels = [];
  const prices = [];
  const volumes = [];
  for (let bin = BIN_COUNT - 1; bin >= 0; bin--) {
    const time = end - bin * BIN_MINUTES * MINUTE;
    labels.push(new Date(time).toISOString().slice(11, 16));
    const close = candles.get(time)?.close;
    prices.push(Number.isFinite(close) && close > 0 ? Number(close.toFixed(2)) : null);

    // Missing minutes invalidate the sum, but an observed closing price is still valid.
    let total = 0;
    for (let i = 0; i < BIN_MINUTES; i++) {
      const turnover = candles.get(time - i * MINUTE)?.turnover;
      if (!Number.isFinite(turnover) || turnover < 0) {
        total = null;
        break;
      }
      total += turnover;
    }
    volumes.push(total === null ? null : Number((total / 1000).toFixed(1)));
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
