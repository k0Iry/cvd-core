const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')


// Current /meta shape: {exchange: [markets]} for BTC and ETH, with matching descriptors.
const metaPayload = (markets, symbols = ['BTC', 'ETH']) => ({
    spot_series: 'spot-v1', contract_series: 'contracts-drb-v1',
    exchanges: Object.entries(markets).map(([exchange, list]) => ({ exchange, markets: list, symbols })),
    instruments: Object.entries(markets).flatMap(([exchange, list]) => list.flatMap(market => symbols.map(symbol => instrument(exchange, market, symbol)))),
});
function prefsHarness(payload, failMeta = false) {
    function select(options) {
        let allowed = options, value = options[0], markup = '';
        return {
            get value() { return value },
            set value(v) { value = allowed.includes(v) ? v : '' },
            get innerHTML() { return markup },
            set innerHTML(html) { markup = html; allowed = [...html.matchAll(/value="([^"]+)"/g)].map(m => m[1]); value = allowed[0] || '' },
        }
    }
    const saved = {}, warnings = [];
    const context = vm.createContext({
        console: { warn(...args) { warnings.push(args.map(String).join(' ')) } },
        fetch: async () => { if (failMeta) throw new Error('offline'); return { ok: true, json: async () => payload } },
        exchangeSel: select(['binance','coinbase','bybit']),
        marketSel: select(['spot','usdm']), symbolSel: select(['BTC','ETH']), tfSel: select(['1m','5m','15m','30m','1h']),
        sourceSeriesEl: {textContent: '', title: ''}, aggToggle: {},
        pluginPrefs: { enabled: {}, modes: {} },
        localStorage: {setItem: (k,v) => saved[k] = v},
    });
    const config = section('const CONFIG = {', 'const elements =');
    vm.runInContext(config + '\n' + section('const fallbackInstruments','function mkChart') + '\n' + section('function marketLabel','const chart =') + '\n' + section('function sanitizePluginPrefs','function pluginEnabled'), context);
    return { run: code => vm.runInContext(code, context), saved, warnings };
}

test('explicit exchange changes preserve derivative intent without reinterpreting bad preferences', async () => {
    const {run}=prefsHarness({contract_series:'contracts-drb-v1',exchanges:[]});
    await run('loadMeta()');
    run('applyPrefs({exchange:"coinbase",market:"usdc",symbol:"BTC"})');
    run('exchangeSel.value="binance";updateOptionsForExchange(true)');
    assert.equal(run('marketSel.value'),'usdm');
    run('exchangeSel.value="coinbase";updateOptionsForExchange(true)');
    assert.equal(run('marketSel.value'),'usdc');
    run('applyPrefs({exchange:"binance",market:"usdc",symbol:"BTC"})');
    assert.equal(run('marketSel.value'),'spot','invalid saved pairing is not a manual exchange change');
});

test('retired exchange cannot reappear from stale metadata or fallback configuration', async () => {
    const payload = metaPayload({bybit:['spot','usdm'], binance:['spot','usdm'], coinbase:['spot','usdm']});
    for (const failMeta of [false,true]) {
        const {run, saved} = prefsHarness(payload,failMeta);
        await run('loadMeta()');
        assert.equal(run('Object.keys(exchangeMeta).includes("bybit")'),false);
        run('applyPrefs({exchange:"bybit",market:"usdm",symbol:"ETH",tf:"1h",accessKey:"test-key",showAgg:true})');
        assert.equal(run('exchangeSel.value'),'binance');
        assert.equal(run('marketSel.value'),'usdm');
        assert.equal(run('symbolSel.value'),'ETH');
        assert.equal(run('tfSel.value'),'1h');
        assert.equal(run('typeof accessKeyInput'),'undefined','no access-key control exists');
        assert.equal(run('aggToggle.checked'),true);
        run('prefsHydrated=true; savePrefs()');
        assert.equal(Object.hasOwn(JSON.parse(saved.cvd_prefs_v1),'accessKey'),false,'legacy key is not re-saved');
    }
});

test('preferences remain usable when storage writes are denied', async () => {
    const {run} = prefsHarness({exchanges:[]});
    await run('loadMeta()');
    run('applyPrefs({exchange:"bybit",symbol:"ETH"}); prefsHydrated=true; localStorage.setItem=()=>{throw new Error("quota")};');
    assert.doesNotThrow(() => run('savePrefs()'));
    assert.equal(run('exchangeSel.value'),'binance');
});

test('valid Coinbase preferences are retained; a retired contract is never mapped to another contract', async () => {
    const {run} = prefsHarness(metaPayload({binance:['spot','usdm'], coinbase:['spot','usdc']}));
    await run('loadMeta()');
    run('applyPrefs({exchange:"coinbase",market:"usdc",symbol:"ETH",tf:"5m"})');
    assert.equal(run('exchangeSel.value'),'coinbase');
    assert.equal(run('marketSel.value'),'usdc');
    assert.equal(run('symbolSel.value'),'ETH');
    assert.equal(run('tfSel.value'),'5m');
    assert.equal(run('sourceSeriesEl.textContent'),'USDC DRB perpetual · independent series');
    run('applyPrefs({exchange:"coinbase",market:"usdm",symbol:"ETH",tf:"5m"})');
    assert.equal(run('exchangeSel.value'),'coinbase');
    assert.equal(run('marketSel.value'),'spot');
    assert.equal(run('symbolSel.value'),'ETH');
    assert.equal(run('sourceSeriesEl.textContent'),'USD spot');
    assert.doesNotMatch(run('sourceSeriesEl.title'),/usdm|moved|carried over/i);
    run('applyPrefs({exchange:"bybit",market:"bad",symbol:"bad",tf:"bad"})');
    assert.equal(run('exchangeSel.value'),'binance');
    assert.equal(run('marketSel.value'),'spot');
    assert.equal(run('symbolSel.value'),'BTC');
    assert.equal(run('tfSel.value'),'1m');
});

test('plugin mode/enable preferences persist generically; invalid entries are dropped', async () => {
    const {run, saved} = prefsHarness({exchanges:[]});
    await run('loadMeta()');
    run('applyPrefs({flowMode:"buy-sell", showLevels:false, tf:"5m", plugins:{enabled:{p:false, q:"yes"}, modes:{"pane:group":"p/out", bad:7}}})');
    run('prefsHydrated=true; savePrefs()');
    const prefs = JSON.parse(saved.cvd_prefs_v1);
    assert.deepEqual(prefs.plugins, {enabled:{p:false}, modes:{'pane:group':'p/out'}}, 'only valid plugin entries are kept; unknown fields never override them');
    assert.equal(Object.hasOwn(prefs, 'flowMode'), false);
    assert.equal(prefs.tf, '5m', 'useful settings survive');
});

test('fields outside the current shape are ignored and pruned; current preferences round-trip', async () => {
    const {run, saved} = prefsHarness({exchanges:[]});
    await run('loadMeta()');
    run('applyPrefs({exchange:"binance",market:"spot",symbol:"ETH",tf:"15m",accessKey:"k",showRd:true,showLevels:false,showAgg:true,flowMode:"buy-sell"}); prefsHydrated=true; savePrefs()');
    const base = {exchange:'binance', symbol:'ETH', market:'spot', tf:'15m', showAgg:true};
    assert.deepEqual(JSON.parse(saved.cvd_prefs_v1), {...base, plugins:{enabled:{}, modes:{}}});
    const current = {...base, market:'usdm', showAgg:false, plugins:{enabled:{levels:false, cvd:true}, modes:{'flow:flow':'flow/buy_sell'}}};
    run('applyPrefs(' + JSON.stringify(current) + '); savePrefs()');
    assert.deepEqual(JSON.parse(saved.cvd_prefs_v1), current, 'current saved preferences are retained exactly');
});

const source = fs.readFileSync(require('node:path').join(__dirname, '../static/js/app.js'), 'utf8')

test('changed frontend modules share one coherent import version', () => {
    const html = fs.readFileSync(require('node:path').join(__dirname, '../static/index.html'), 'utf8')
    const versions = new Set([...html.matchAll(/\?v=([\w-]+)/g), ...source.matchAll(/\?v=([\w-]+)/g)].map(m => m[1]))
    assert.deepEqual([...versions], ['local-wasm-27'])
})

test('charts keep LWC 5.1 series stacking on hover (5.2+ default is true)', () => {
    assert.match(section('function mkChart(', 'function marketLabel('), /\bhoveredSeriesOnTop:\s*false\b/)
})
const chartSource = fs.readFileSync(require('node:path').join(__dirname, '../static/js/chart.js'), 'utf8').replace(/^export /gm, '')
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end)) }
function harness() {
    const requests = []
    const timers = new Map()
    const sockets = []
    let nextTimer = 0
    const noop = () => {}
    const updates = []
    const series = { update: point => updates.push(point) }
    class MockSocket {
        static OPEN = 1
        static CLOSING = 2
        static CLOSED = 3
        readyState = 1
        constructor(url) { this.url = url; sockets.push(this) }
        send() {}
        close() { this.readyState = 3; this.onclose?.() }
    }
    const context = vm.createContext({
        URL, AbortController, DOMException, console, Map, Date,
        document: { hidden: false }, chartNeedsRender: false, fullWrites: 0, readoutWrites: 0, timeReads: 0,
        pendingChartRange: null, initialViewportPending: false, cancelVisualWork: noop, cancelChartPick: noop,
        renderedWindow: { start: 0, bars: [] }, refreshRenderWindow: noop,
        currentChartRange: () => null,
        visualWorkSuspended: () => false,
        location: { origin: 'http://localhost', protocol: 'http:', host: 'localhost' },
        fetch: (url, options) => new Promise(resolve => requests.push({ url, options, resolve })),
        requestAnimationFrame: callback => callback(),
        setInterval: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer },
        clearInterval: timer => timers.delete(timer), setTimeout: noop, clearTimeout: noop, WebSocket: MockSocket,
        exchangeSel: { value: 'binance' }, symbolSel: { value: 'BTC' }, marketSel: { value: 'spot' }, tfSel: { value: '1m' },
        statusEl: {}, historyPageSize: () => 2,
        chart: { timeScale: () => ({ getVisibleLogicalRange: () => null }) },
        updateDocumentTitle: noop, resetViewport: noop, syncPaneLayout: noop,
        clearScheduledSegmentedRefresh: noop, scheduleSegmentedRefresh: noop, applyHistoryIndicators: noop, noteDataChanged: noop, invalidateLocalAt: noop,
        baseRevs: new Map(), baseEpoch: 0, noteBaseRev: noop, pruneBaseRevs: noop, baseSuperseded: () => false, handleIndicatorEvent: noop, resyncIndicators: noop,
        pluginStatus: {}, renderPluginControls: noop, syncBookPanel: noop,
        // Stands in for the two default public plugin outputs (CVD line + selected Flow).
        updatePluginPoint: bar => { series.update(bar); series.update(bar) },
        priceSeries: series, backboneSeries: series,
        pricePointForBar: bar => bar, updateFlowReadout: () => context.readoutWrites++, sourceRestarts: 0, restartSourceStatus: () => context.sourceRestarts++, useAggregateMode: () => false,
        CONFIG: { FETCH_COOLDOWN: 0, LIVE_RECONCILE_MS: 1000 }, warmupPrepending: false, localOlderPages: [],
        warmupTimer: null, warmupFlushTimer: null, olderRetryTimer: null, localCoverage: new Map(), cancelUserOlder: noop,
        renderedPreviousBar: null, forEachRenderer: noop, queueChartRender: noop,
    })
    vm.runInContext(chartSource, context)
    const config = section('const CONFIG = {', 'const elements =');
    vm.runInContext(config + '\nCONFIG.LIVE_RECONCILE_MS=1000; CONFIG.FETCH_COOLDOWN=0;\n' + section('const fallbackInstruments', 'function savePrefs') + '\n' + section('let programmaticRangeChange', 'function useAggregateMode')
        + '\n' + section('function assertSourceSeries', 'function updateOptionsForExchange')
        + '\n' + section('let timelineTimes', 'function selectRenderWindow')
        + '\nfunction setBars(bars) { fullWrites++; page.bars = bars; renderedWindow.bars = bars.slice(); page.oldestTime = bars[0]?.time ?? null; page.newestTime = bars.at(-1)?.time ?? null }\n'
        + section('async function fetchHistory', 'chart.timeScale().subscribeVisibleLogicalRangeChange')
        + section('function stopRealtimeSocket', 'async function resumeUpdates')
        + '\nensureModeConnections = () => {};'
        + '\nfunction liveFrame(frame) { applyRealtimePayload({ series: sourceSeries(marketSel.value), epoch: 7, rev: 0, ...frame }) }', context)
    return { context, requests, timers, sockets, updates, run: code => vm.runInContext(code, context) }
}
function respond(request, bars, extra = {}) {
    request.resolve({ ok: true, json: async () => ({ series: request.url.searchParams.get('series'), epoch: 7, bars, realtime_enabled: true, has_more_after: false, ...extra }) })
}

test('long default-chart history skips identical data and only submits changed tail', () => {
    const { run, updates } = harness()
    run('page.bars = Array.from({length:16000}, (_, index) => ({time:index+1, price_close:1, iv:["ready"], quality:null})); page.newestTime=16000')
    run('renderedWindow.bars = page.bars.slice()')
    run('for (const bar of page.bars) { const time=bar.time;Object.defineProperty(bar,"time",{enumerable:true,get(){timeReads++;return time}}) }')
    run('setMergedBars(mergeHistoryBars([{quality:null, iv:["ready"], price_close:1, time:16000}]))')
    assert.equal(run('fullWrites'), 0)
    assert.equal(updates.length, 0)
    assert.ok(run('timeReads') < 30, 'unchanged overlap does not scan all history timestamps')
    run('setMergedBars(mergeHistoryBars([{time:16001,price_close:3}, {time:16000,price_close:2,iv:["ready"],quality:null}]))')
    assert.equal(run('fullWrites'), 0)
    assert.equal(updates.length, 8, 'four base series updates per changed bar (price, CVD, selected flow, zero)')
    assert.equal(run('page.bars.length'), 16001)
    assert.equal(run('page.bars.at(-2).price_close'), 2)
    assert.equal(run('readoutWrites'), 1, 'one readout per history tail batch')
    run('setMergedBars(mergeHistoryBars([{time:120,price_close:1,quality:null,cvd_usdt:42}]))')
    assert.equal(run('fullWrites'), 0, 'same-time historical CVD correction is a sparse patch, not a full render')
    assert.equal(run('page.bars[119].cvd_usdt'), 42)
    assert.deepEqual(updates.slice(8).map(p => p.time), [120, 121], 'only the corrected candle and its successor are redrawn')
    const fixed = updates.length
    run('liveFrame({bar:{time:16001,price_close:3}})')
    assert.equal(updates.length, fixed, 'identical realtime payload skips chart updates')
    const readouts = run('readoutWrites')
    run('setMergedBars(mergeHistoryBars([{time:16001,price_close:3,quality:null}]))')
    assert.equal(updates.length, fixed, 'explicit quality withdrawal is metadata-only: zero chart redraws')
    for (const where of ['page.bars', 'renderedWindow.bars']) {
        assert.equal(run(`Object.prototype.hasOwnProperty.call(${where}.at(-1), "quality")`), true, `${where} tail carries explicit quality own property`)
        assert.equal(run(`${where}.at(-1).quality`), null, `${where} tail quality is explicit null`)
    }
    assert.equal(run('readoutWrites'), readouts + 1, 'quality withdrawal refreshes the readout')
    run('marketSel.value="coinm";setMergedBars(mergeHistoryBars([{time:16002,price_close:4}]))')
    assert.equal(updates.length, fixed + 4, 'validated contract history uses the same tail renderer')
    run('chartNeedsRender=true;setMergedBars(mergeHistoryBars([{time:16002,price_close:4}]))')
    assert.equal(run('fullWrites'), 0, 'identical history does not force another pending render')
})

test('old selection response cannot overwrite a newer reload even when abort is ignored', async () => {
    const { run, requests } = harness()
    const old = run('reload()')
    run('symbolSel.value = "ETH"')
    const current = run('reload()')
    assert.equal(requests[0].options.signal.aborted, true)
    respond(requests[1], [{ time: 2, symbol: 'ETH' }])
    await current
    respond(requests[0], [{ time: 1, symbol: 'BTC' }])
    await old
    assert.equal(run('page.bars[0].symbol'), 'ETH')
})

test('HTTP errors remain errors rather than pretending history is empty', async () => {
    const { run, requests } = harness()
    const pending = run('fetchHistory(2)')
    requests[0].resolve({ ok: false, status: 503 })
    await assert.rejects(pending, /503/)
})

test('reconnect paginates with overlap and closed history wins over buffered partial bars', async () => {
    const { run, requests } = harness()
    run('setBars([{time: 60, value: "partial"}]); page.confirmedTime = 60')
    const pending = run('catchUpHistory(wsGeneration, new Map([[60, {series: "spot-v1", epoch: 7, rev: 0, bar: {time: 60, value: "stale"}}], [240, {series: "spot-v1", epoch: 7, rev: 0, bar: {time: 240, value: "live"}}]]))')
    assert.equal(requests[0].url.searchParams.get('after'), '59')
    respond(requests[0], [{ time: 60, value: 'closed' }, { time: 120 }], { has_more_after: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests[1].url.searchParams.get('after'), '120')
    respond(requests[1], [{ time: 180 }])
    assert.equal(await pending, true)
    assert.equal(run('JSON.stringify(page.bars.map(bar => bar.time))'), '[60,120,180,240]')
    assert.equal(run('page.bars[0].value'), 'closed')
})

test('closed socket catchup cannot mutate the chart', async () => {
    const { run, requests } = harness()
    const pending = run('catchUpHistory(wsGeneration, new Map())')
    run('wsGeneration += 1')
    respond(requests[0], [{ time: 60 }])
    assert.equal(await pending, false)
    assert.equal(run('page.bars.length'), 0)
    assert.equal(run('page.confirmedTime'), null)
})

test('empty chart accepts first realtime bar', () => {
    const { run } = harness()
    run('liveFrame({bar: {time: 60}})')
    assert.equal(run('page.oldestTime'), 60)
    assert.equal(run('page.newestTime'), 60)
})

test('persistence lag cannot advance the confirmed cursor past missing history', async () => {
    const { run, requests } = harness()
    run('applyHistoryPage({bars: [{time: 60}], realtime_enabled: true}); liveFrame({bar: {time: 240}})')
    const first = run('catchUpHistory(wsGeneration, new Map())')
    assert.equal(requests[0].url.searchParams.get('after'), '59')
    respond(requests[0], [{ time: 60 }])
    await first
    assert.equal(run('page.confirmedTime'), 60)
    const retry = run('catchUpHistory(wsGeneration, new Map())')
    assert.equal(requests[1].url.searchParams.get('after'), '59')
    respond(requests[1], [{ time: 60 }, { time: 120 }, { time: 180 }])
    await retry
    assert.equal(run('JSON.stringify(page.bars.map(bar => bar.time))'), '[60,120,180,240]')
    assert.equal(run('page.confirmedTime'), 180)
})

test('forward pagination merges missing bars even when realtime advances during the request', async () => {
    const { run, requests } = harness()
    run('applyHistoryPage({bars: [{time: 60}], has_more_after: true, realtime_enabled: true})')
    const pending = run('loadMoreAfter()')
    run('liveFrame({bar: {time: 240}})')
    respond(requests[0], [{ time: 120 }, { time: 180 }])
    await pending
    assert.equal(run('JSON.stringify(page.bars.map(bar => bar.time))'), '[60,120,180,240]')
    assert.equal(run('page.confirmedTime'), 180)
})

test('empty live history can fill on a later live catch-up', async () => {
    const { run, requests } = harness()
    run('applyHistoryPage({bars: [], realtime_enabled: true})')
    assert.equal(run('statusEl.textContent'), 'live')
    const pending = run('catchUpHistory(wsGeneration, new Map())')
    assert.equal(requests[0].url.searchParams.has('after'), false)
    assert.equal(requests[0].url.searchParams.has('key'), false)
    respond(requests[0], [{ time: 60 }])
    assert.equal(await pending, true)
    assert.equal(run('page.newestTime'), 60)
    assert.equal(run('page.confirmedTime'), 60)
})

test('live sockets periodically reconcile history and release timers on stop', async () => {
    const { run, requests, timers, sockets } = harness()
    run('applyHistoryPage({bars: [{time: 60}], realtime_enabled: true}); connectWs()')
    assert.equal(new URL(String(sockets[0].url)).searchParams.has('key'), false, 'live socket is anonymous')
    const opened = sockets[0].onopen()
    assert.equal(requests[0].url.searchParams.has('key'), false, 'catch-up HTTP is anonymous')
    respond(requests[0], [{ time: 60 }])
    await opened
    const reconcile = [...timers.values()].find(timer => timer.delay === 1000)
    assert.ok(reconcile)
    reconcile.callback()
    sockets[0].onmessage({ data: JSON.stringify({ series: 'spot-v1', epoch: 7, rev: 0, bar: { time: 180 } }) })
    respond(requests[1], [{ time: 60 }, { time: 120 }])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(run('JSON.stringify(page.bars.map(bar => bar.time))'), '[60,120,180]')
    assert.equal(run('page.confirmedTime'), 120)
    run('stopRealtimeSocket()')
    assert.equal(timers.size, 0)
})

test('Coinbase meta, stale meta, and fallback never resurrect retired usdm', async () => {
    for (const [payload, fail, usdc] of [
        [metaPayload({coinbase:['spot','usdc']}),false,true],
        [metaPayload({coinbase:['spot']}),false,false],
        [metaPayload({coinbase:['spot','usdm']}),false,false],
        [{...metaPayload({coinbase:['spot','usdm']}),contract_series:'old'},false,true],
        [{},true,true],
    ]) {
        const {run} = prefsHarness(payload, fail);
        await run('loadMeta()');
        assert.equal(run('exchangeMeta.coinbase.markets.includes("usdm")'),false);
        assert.equal(run('exchangeMeta.coinbase.markets.includes("usdc")'),usdc);
        run('applyPrefs({exchange:"coinbase",market:"usdm",symbol:"ETH"})');
        assert.equal(run('marketSel.value'),'spot','retired contract is not mapped to DRB USDC');
        assert.equal(run('sourceSeriesEl.textContent'),'USD spot');
        run('applyPrefs({exchange:"coinbase",market:"usdc",symbol:"ETH"})');
        assert.equal(run('marketSel.value'),usdc ? 'usdc' : 'spot');
        run('applyPrefs({exchange:"coinbase",market:"unknown"})');
        assert.equal(run('marketSel.value'),'spot');
    }
});

const instrument = (exchange, market, symbol) => {
    const quote = exchange === 'coinbase' ? (market === 'spot' ? 'USD' : 'USDC') : market.endsWith('_usdc') ? 'USDC' : market === 'coinm' ? 'USD' : 'USDT';
    const category = ['spot', 'spot_usdc'].includes(market) ? 'spot' : 'contract';
    return {exchange, market, symbol, native_symbol: exchange === 'binance' ? (market === 'coinm' ? `${symbol}USD_PERP` : `${symbol}${quote}`) : market === 'spot' ? `${symbol}-USD` : `${symbol}_USDC-PERPETUAL`,
        category, contract_kind: category === 'spot' ? null : market === 'coinm' ? 'inverse' : 'linear', quote_asset: quote,
        settlement_asset: category === 'spot' ? null : market === 'coinm' ? symbol : quote};
};
test('only validated producer instruments expose new combinations; invalid metadata uses the offline fallback', async () => {
    const payload = {spot_series:'spot-v1', contract_series:'contracts-drb-v1', exchanges:[{exchange:'binance', markets:['spot','usdm','spot_usdc','usdm_usdc'],symbols:['BTC','ETH']}],
        instruments:[instrument('binance','spot','BTC'), instrument('binance','usdm','BTC'), instrument('binance','spot_usdc','BTC'), instrument('binance','usdm_usdc','ETH'),
            instrument('coinbase','spot_usdc','BTC'), {...instrument('binance','spot_usdc','ETH'), quote_asset:'USDT'}]};
    const {run} = prefsHarness(payload); await run('loadMeta()');
    assert.equal(run('exchangeMeta.binance.markets.includes("spot_usdc")'),true);
    run('applyPrefs({exchange:"binance",market:"spot_usdc",symbol:"BTC"})');
    assert.equal(run('marketSel.value'),'spot_usdc');
    assert.match(run('marketSel.innerHTML'), /value="spot_usdc">USDC spot<\/option>/);
    assert.match(run('marketSel.innerHTML'), /value="usdm">USDT linear perpetual<\/option>/);
    assert.match(run('sourceSeriesEl.textContent'), /USDC spot/);
    run('symbolSel.value="ETH";updateOptionsForSymbol()');
    assert.match(run('marketSel.innerHTML'), /value="usdm_usdc">USDC linear perpetual<\/option>/);
    assert.equal(run('marketSel.value'),'usdm_usdc', 'invalid market/symbol pairing cannot be constructed');
    run('applyPrefs({exchange:"binance",market:"usdm_usdc",symbol:"ETH"})');
    assert.equal(run('marketSel.value'),'usdm_usdc');
    assert.match(run('sourceSeriesEl.textContent'), /USDC linear perpetual/);
    const fallback = {binance:{markets:['spot','usdm','coinm'],symbols:['BTC','ETH']},coinbase:{markets:['spot','usdc'],symbols:['BTC','ETH']}};
    // `exchanges` alone must not narrow or widen the fallback: the payload is rejected whole.
    const narrow = {...payload, exchanges:[{exchange:'binance',markets:['spot','spot_usdc'],symbols:['BTC']}]};
    for (const [meta, fail, warned] of [[{...narrow, instruments:undefined},false,/instruments/], [{...narrow, instruments:{}},false,/instruments/],
        [{...narrow, spot_series:'stale'},false,/spot series/], [{...narrow, spot_series:undefined},false,/spot series/], [null,true,/offline/],
        [{...payload, instruments:[{...instrument('binance','spot_usdc','BTC'),native_symbol:'BTCUSDT'}]},false,null]]) {
        const old = prefsHarness(meta, fail); await old.run('loadMeta()');
        assert.deepEqual(JSON.parse(old.run('JSON.stringify(exchangeMeta)')), fallback);
        assert.equal(old.run('availableInstruments.length'),10);
        assert.equal(old.run('availableInstruments.some(i => i.market.endsWith("_usdc"))'),false);
        if (warned) assert.match(old.warnings.join('\n'), warned); else assert.equal(old.warnings.length,0);
    }
});

test('new spot uses spot-v1 and refuses absent series and mismatched source identity', async () => {
    const {run,requests,sockets} = harness();
    run('marketSel.value="spot_usdc"; availableInstruments=[...availableInstruments,SOURCE_INSTRUMENTS["binance:spot_usdc:BTC"]]');
    let pending=run('fetchHistory(2)');
    assert.equal(requests.at(-1).url.searchParams.get('series'),'spot-v1');
    respond(requests.at(-1),[{time:60}],{series:undefined});
    await assert.rejects(pending,/series/i);
    pending=run('fetchHistory(2)');
    respond(requests.at(-1),[{time:60}],{series:'spot-v1',exchange:'binance',market:'spot'});
    await assert.rejects(pending,/source/i);
    run('connectWs()');
    assert.equal(new URL(sockets[0].url).searchParams.get('series'),'spot-v1');
    sockets[0].onmessage({data:JSON.stringify({series:'spot-v1',epoch:7,rev:0,market:'spot',bar:{time:60}})});
    assert.equal(sockets[0].readyState,3);
    assert.equal(run('page.bars.length'),0);
});

test('new-source empty history is labeled unknown, never complete or zero', () => {
    const {run}=harness();
    run('availableInstruments=[...availableInstruments,SOURCE_INSTRUMENTS["binance:usdm_usdc:BTC"]]; marketSel.value="usdm_usdc"; applyHistoryPage({bars:[],has_more_before:false,has_more_after:false,realtime_enabled:true})');
    assert.equal(run('statusEl.textContent'),'no stored history yet');
    assert.equal(run('page.bars.length'),0);
    run('liveFrame({bar:{time:60,cvd_usdt:5}})');
    assert.equal(run('statusEl.textContent'),'live · history starting');
});

test('USDT→USDC switch fences late same-series history and old socket frames; delayed poll stays on USDC', async () => {
    const {run,requests,sockets} = harness();
    run('availableInstruments=[...availableInstruments,SOURCE_INSTRUMENTS["binance:spot_usdc:BTC"]]');
    const old = run('reload()');
    run('connectWs()');
    const oldSocket = sockets.at(-1);
    run('marketSel.value="spot_usdc"');
    const current = run('reload()');
    assert.equal(requests[0].options.signal.aborted,true);
    assert.equal(oldSocket.readyState,3);
    assert.equal(requests[1].url.searchParams.get('market'),'spot_usdc');
    assert.equal(requests[1].url.searchParams.get('series'),'spot-v1');
    respond(requests[1],[{time:60,cvd_usdt:7}],{series:'spot-v1'});
    await current;
    respond(requests[0],[{time:60,cvd_usdt:900}],{series:'spot-v1'});
    await old;
    oldSocket.onmessage({data:JSON.stringify({series:'spot-v1',epoch:7,rev:0,bar:{time:120,cvd_usdt:999}})});
    assert.equal(run('page.bars[0].cvd_usdt'),7);
    assert.equal(run('page.bars.length'),1);
    run('page.reachedEnd=false');
    const forward=run('loadMoreAfter()');
    assert.equal(requests[2].url.searchParams.get('market'),'spot_usdc');
    assert.equal(requests[2].url.searchParams.get('series'),'spot-v1');
    respond(requests[2],[],{series:'spot-v1'});
    await forward;
    assert.equal(run('page.bars[0].cvd_usdt'),7);
});

test('unsupported venue/market pair is refused before opening HTTP or WS', async () => {
    const {run,requests,sockets}=harness();
    run('exchangeSel.value="coinbase"; marketSel.value="spot_usdc"');
    await assert.rejects(run('fetchHistory(2)'), /Unsupported source/);
    assert.throws(() => run('connectWs()'), /Unsupported source/);
    assert.equal(requests.length,0);
    assert.equal(sockets.length,0);
});

test('contract history URL carries series and refuses wrong or missing responses before chart changes', async () => {
    const {run,requests} = harness();
    run('marketSel.value="usdc"; exchangeSel.value="coinbase"');
    for (const series of [undefined, 'spot-v1', 'old']) {
        const pending = run('fetchHistory(2)');
        assert.equal(requests.at(-1).url.searchParams.get('series'),'contracts-drb-v1');
        respond(requests.at(-1), [{time:60,cvd_usdt:100}], {series});
        await assert.rejects(pending, /series/i);
        assert.equal(run('page.bars.length'),0);
    }
    const pending = run('fetchHistory(2)');
    respond(requests.at(-1), [{time:60}], {series:'contracts-drb-v1'});
    assert.equal((await pending).bars[0].time,60);
});

test('USDT spot sends spot-v1 and refuses a missing or wrong series or epoch in HTTP and realtime', async () => {
    const {run,requests,sockets} = harness();
    for (const [extra, reason] of [
        [{series:undefined},/series/i], [{series:null},/series/i], [{series:'contracts-drb-v1'},/series/i],
        [{epoch:undefined},/epoch/i], [{epoch:'7'},/epoch/i],
    ]) {
        const pending = run('fetchHistory(2)');
        assert.equal(requests.at(-1).url.searchParams.get('series'),'spot-v1');
        respond(requests.at(-1), [{time:60}], {invalid_times:[120], ...extra});
        await assert.rejects(pending,reason);
        for (const body of [{bar:{time:60}}, {action:'invalidate',invalid_time:60}]) {
            const frame = JSON.stringify({series:'spot-v1',epoch:7,rev:1,...body,...extra});
            assert.throws(() => run(`applyRealtimePayload(${frame})`),reason);
            run('connectWs()');
            assert.equal(new URL(sockets.at(-1).url).searchParams.get('series'),'spot-v1');
            sockets.at(-1).onmessage({data:frame});
            assert.equal(sockets.at(-1).readyState,3,'refused frame drops the socket');
        }
        assert.equal(run('page.bars.length'),0);
        assert.equal(run('producerEpoch'),null,'refused data never establishes an epoch');
        assert.equal(run('invalidPoison.size'),0,'refused data never poisons');
    }
    const pending = run('fetchHistory(2)'); respond(requests.at(-1), [{time:60}]);
    assert.equal((await pending).bars[0].time,60);
    run('applyRealtimePayload({series:"spot-v1",epoch:7,rev:0,bar:{time:60}})');
    assert.equal(run('page.bars.length'),1);
});

test('realtime bars and invalidations require an explicit nonnegative safe integer rev before buffering or application', async () => {
    const bodies = [{action:'append',bar:{time:120}}, {action:'invalidate',invalid_time:60}];
    for (const rev of [undefined, null, '1', -1, 1.5, 2 ** 53]) for (const body of bodies) {
        const label = `${body.action} rev ${rev}`;
        const {run,requests,sockets} = harness();
        const frame = JSON.stringify({series:'spot-v1',epoch:7,...body,rev});
        const send = () => sockets.at(-1).onmessage({data:frame});
        run('connectWs()');
        const refused = sockets[0].onopen();
        send();
        assert.equal(sockets[0].readyState,3,`${label}: refused while syncing`);
        assert.equal(run('producerEpoch'),null,`${label}: never establishes an epoch`);
        respond(requests[0],[{time:60}]);
        await refused;
        assert.equal(run('page.bars.length'),0,`${label}: the refused connection merges nothing`);
        run('connectWs()');
        const opened = sockets[1].onopen();
        respond(requests[1],[{time:60}]);
        await opened;
        assert.notEqual(sockets[1].readyState,3);
        send();
        assert.equal(sockets[1].readyState,3,`${label}: refused while live`);
        assert.throws(() => run(`applyRealtimePayload(${frame})`),/rev/i,label);
        assert.deepEqual(times(run),[60],`${label}: never applied`);
        assert.equal(run('invalidPoison.size'),0,`${label}: never poisons`);
    }
    // Explicit 0 is a valid rev, buffered and live.
    const {run,requests,sockets} = harness();
    const send = body => sockets[0].onmessage({data:JSON.stringify({series:'spot-v1',epoch:7,rev:0,...body})});
    run('connectWs()');
    const opened = sockets[0].onopen();
    send({action:'append',bar:{time:120,v:'first'}});
    send({action:'replace_last',bar:{time:120,v:'second'}});
    respond(requests[0],[{time:60}]);
    await opened;
    assert.deepEqual(times(run),[60,120]);
    assert.equal(run('page.bars[1].v'),'second');
    send({action:'invalidate',invalid_time:120});
    assert.deepEqual(times(run),[60]);
    assert.equal(run('invalidPoison.get(120).rev'),0);
    assert.notEqual(sockets[0].readyState,3);
});

test('source change aborts old HTTP and socket; wrong-series WS never buffers or paints', async () => {
    const {run,requests,sockets} = harness();
    const old = run('reload()');
    run('marketSel.value="usdc"; exchangeSel.value="coinbase"');
    const next = run('reload()');
    assert.equal(requests[0].options.signal.aborted,true);
    assert.equal(run('sourceRestarts'),2,'each selection reload restarts the selected-source status updater');
    respond(requests[1],[{time:60}],{series:'contracts-drb-v1'});
    await next; respond(requests[0],[{time:30}]); await old;
    assert.equal(run('page.bars[0].time'),60);
    run('connectWs()');
    assert.equal(new URL(sockets[0].url).searchParams.get('series'),'contracts-drb-v1');
    sockets[0].onmessage({data:JSON.stringify({epoch:7,rev:0,bar:{time:120}})});
    assert.equal(sockets[0].readyState,3);
    assert.equal(run('page.bars.length'),1);
});


test('socket source switch closes old feed and rejects wrong series during catchup', async () => {
    const {run,requests,sockets} = harness();
    run('connectWs()');
    sockets[0].onmessage({data:JSON.stringify({series:'contracts-drb-v1',epoch:7,rev:0,bar:{time:30}})});
    assert.equal(sockets[0].readyState,3);
    run('connectWs()');
    const previous = sockets[1];
    run('marketSel.value="usdc"; exchangeSel.value="coinbase"; connectWs()');
    assert.equal(previous.readyState,3);
    const opened = sockets[2].onopen();
    sockets[2].onmessage({data:JSON.stringify({epoch:7,rev:0,bar:{time:60}})});
    assert.equal(sockets[2].readyState,3);
    respond(requests[0],[],{series:'contracts-drb-v1'});
    await opened;
    assert.equal(run('page.bars.length'),0);
});

test('history merge touches only the changed suffix yet stays correct for prepend, gaps and out-of-order corrections', () => {
    const { run } = harness()
    run('page.bars = Array.from({length:16000}, (_, index) => ({time:(index+1)*60, price_close:1})); page.newestTime=960000')
    run('globalThis.original = page.bars; for (const bar of page.bars) { const time=bar.time;Object.defineProperty(bar,"time",{enumerable:true,get(){timeReads++;return time}}) }')
    run('timeReads = 0; globalThis.same = mergeHistoryBars([{time:960000, price_close:1}])')
    assert.equal(run('same === original'), true, 'identical page keeps array identity')
    run('timeReads = 0; globalThis.tail = mergeHistoryBars([{time:960060,price_close:5},{time:959940,price_close:2}])')
    assert.ok(run('timeReads') < 200, `tiny changed suffix avoids whole-cache Map/sort (${run('timeReads')} time reads)`)
    assert.equal(run('tail !== original'), true, 'changed page is a new reference')
    assert.equal(run('tail.length'), 16001)
    assert.equal(run('original.length'), 16000, 'cached array is not mutated in place')
    assert.equal(run('tail[15998].price_close'), 2)
    assert.equal(run('tail.at(-1).time'), 960060)
    assert.equal(run('tail.slice(0, 15998).every((bar, index) => bar === original[index])'), true, 'untouched prefix keeps bar identity')
    run('page.bars = tail')
    const merged = run('JSON.stringify(mergeHistoryBars([{time:30,price_close:9},{time:6000,price_close:8},{time:90,price_close:7},{time:90,price_close:6},{time:960090,price_close:4}]).map(b=>[b.time,b.price_close]).filter(([t])=>t<=120||t===6000||t>=960060))')
    assert.equal(merged, JSON.stringify([[30,9],[60,1],[90,6],[120,1],[6000,8],[960060,5],[960090,4]]), 'prepend, gap insert, duplicate-last-wins and append')
    const sorted = run('(() => { const out = mergeHistoryBars([{time:6030,price_close:3},{time:45,price_close:3}]); return out.every((b,i)=>i===0||out[i-1].time<b.time) && out.length === 16003 })()')
    assert.equal(sorted, true)
})

test('producer-derived instruments fixture matches frontend descriptors exactly (A types.rs INSTRUMENTS)', async () => {
    const configContext = vm.createContext({})
    vm.runInContext(section('const CONFIG = {', 'const elements =') + '\n;({ SOURCE_INSTRUMENTS, validInstrument, sourceSeries })', configContext)
    const { SOURCE_INSTRUMENTS, validInstrument, sourceSeries } = vm.runInContext('({ SOURCE_INSTRUMENTS, validInstrument, sourceSeries })', configContext)
    const produced = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'fixtures/usdc-producer-instruments.json'), 'utf8'))
    assert.equal(produced.length, Object.keys(SOURCE_INSTRUMENTS).length)
    for (const item of produced) assert.ok(validInstrument(item), JSON.stringify(item))
    const usdcSpot = produced.filter(i => i.market === 'spot_usdc')
    assert.deepEqual(usdcSpot.map(i => [i.category, i.contract_kind, i.quote_asset, sourceSeries(i.market)]),
        [['spot', null, 'USDC', 'spot-v1'], ['spot', null, 'USDC', 'spot-v1']])
    assert.ok(produced.filter(i => i.market === 'usdm_usdc').every(i => i.category === 'contract' && i.settlement_asset === 'USDC' && sourceSeries(i.market) === 'contracts-drb-v1'))
    assert.ok(!produced.some(i => i.exchange === 'bybit' || (i.exchange === 'coinbase' && i.market === 'usdm')))
    for (const field of ['quote_asset', 'native_symbol', 'category'])
        assert.ok(!validInstrument({ ...produced.find(i => i.market === 'usdm_usdc'), [field]: 'USDT' }), field)
})

// ---- V2 validity: producer invalid buckets at the browser boundary (harness: real app.js sections, mocked chart) ----
const times = run => JSON.parse(run('JSON.stringify(page.bars.map(b => b.time))'))
const poison = run => JSON.parse(run('JSON.stringify([...invalidPoison.keys()].sort((a,b)=>a-b))'))

test('validity: HTTP invalid_times poisons and removes the cached bucket; neither a stale NOR a later-started unmarked page resurrects it; only a revision-bound valid mark repairs', async () => {
    const { run, requests } = harness()
    run('setBars([{time:60,v:1},{time:120,v:2},{time:180,v:3}])')
    const older = run('fetchHistory(2, null, 0)')          // request A starts BEFORE the invalidation
    const p = run('fetchHistory(2, null, 59)')             // request B reports 120 invalid
    respond(requests[1], [{ time: 180, v: 3 }], { invalid_times: [120] })
    await p
    assert.deepEqual(times(run), [60, 180], 'invalid bucket removed, not zero-filled')
    assert.deepEqual(poison(run), [120])
    respond(requests[0], [{ time: 120, v: 'stale' }, { time: 180, v: 3 }])
    const a = await older
    assert.deepEqual(a.bars.map(b => b.time), [180], 'stale earlier-started page row for 120 dropped')
    assert.deepEqual(poison(run), [120])
    // NEGATIVE control (retired request-order semantics): a page that merely
    // STARTED later carries no revision proof; the DB/outbox may lag.
    const newer = run('fetchHistory(2, null, 59)')
    respond(requests[2], [{ time: 120, v: 'unmarked' }])
    const c = await newer
    assert.deepEqual(c.bars.map(b => b.time), [], 'unmarked later-started row cannot repair')
    assert.deepEqual(poison(run), [120])
    // POSITIVE: a revision-bound valid mark (producer overlay) repairs.
    const marked = run('fetchHistory(2, null, 59)')
    respond(requests[3], [{ time: 120, v: 'fixed' }], { epoch: 7, validity: [{ time: 120, rev: 4, valid: true }] })
    const d = await marked
    assert.deepEqual(d.bars.map(b => b.v), ['fixed'])
    assert.deepEqual(poison(run), [], 'revision-bound valid mark repairs')
    // No resurrection: the stale invalid observation (rev 0 DB fact) replayed after the repair stays fenced.
    const replay = run('fetchHistory(2, null, 59)')
    respond(requests[4], [], { epoch: 7, invalid_times: [120] })
    await replay
    assert.deepEqual(poison(run), [], 'DB-only invalid fact older than the proven repair is fenced')
})

test('validity: WS invalidate removes the bucket, older-rev frames stay fenced, newer-rev valid repair re-inserts (interior + tail)', () => {
    const { run } = harness()
    run('setBars([{time:60,v:1},{time:120,v:2},{time:180,v:3}])')
    run('liveFrame({rev:10, action:"invalidate", invalid_time:120})')
    assert.deepEqual(times(run), [60, 180])
    assert.deepEqual(poison(run), [120])
    run('liveFrame({rev:9, action:"replace_last", bar:{time:120,v:"old"}})')
    assert.deepEqual(times(run), [60, 180], 'stale pre-invalidation frame cannot resurrect')
    run('liveFrame({rev:10, action:"invalidate", invalid_time:120})')
    assert.deepEqual(poison(run), [120], 'duplicate invalidation idempotent')
    run('liveFrame({rev:11, action:"append", bar:{time:120,v:"fixed"}})')
    assert.deepEqual(times(run), [60, 120, 180])
    assert.equal(run('page.bars[1].v'), 'fixed')
    assert.deepEqual(poison(run), [])
    // tail bucket invalidated then repaired
    run('liveFrame({rev:12, action:"invalidate", invalid_time:180})')
    assert.deepEqual(times(run), [60, 120])
    run('liveFrame({rev:13, action:"replace_last", bar:{time:180,v:"tail"}})')
    assert.deepEqual(times(run), [60, 120, 180])
    assert.equal(run('page.bars[2].v'), 'tail')
    assert.throws(() => run('liveFrame({rev:14, action:"invalidate", invalid_time:"x"})'))
})

test('validity: reconnect alone (wsGeneration) is NOT a producer restart; only a new connection delivering a new epoch may repair an old-counter poison', () => {
    const { run } = harness()
    run('setBars([{time:60},{time:120}])')
    run('adoptConnectionEpoch({epoch:11}, 1); liveFrame({epoch:11, rev:500, action:"invalidate", invalid_time:120})')
    // NEGATIVE: same producer, reconnected; a rev-3 frame is OLDER than rev 500.
    run('wsGeneration += 1; adoptConnectionEpoch({epoch:11}, 2)')
    run('liveFrame({epoch:11, rev:3, action:"append", bar:{time:120,v:"stale"}})')
    assert.deepEqual(times(run), [60], 'reconnect without new epoch cannot repair')
    assert.deepEqual(poison(run), [120])
    // POSITIVE: a newer connection delivers a new producer epoch; its rev>0 repairs.
    run('wsGeneration += 1; adoptConnectionEpoch({epoch:22}, 3)')
    assert.equal(run('producerEpoch'), 22)
    run('liveFrame({epoch:22, rev:3, action:"append", bar:{time:120,v:"after-restart"}})')
    assert.deepEqual(times(run), [60, 120])
    assert.deepEqual(poison(run), [])
})

test('validity H1: a delayed OLD-epoch observation neither rolls back the incarnation nor poisons/repairs (HTTP and WS)', async () => {
    const { run, requests } = harness()
    run('setBars([{time:60},{time:120},{time:180}])')
    run('adoptConnectionEpoch({epoch:11}, 1)')
    run('wsGeneration += 1; adoptConnectionEpoch({epoch:22}, 2)')          // producer restarted
    run('liveFrame({epoch:22, rev:5, action:"invalidate", invalid_time:180})')
    // delayed old-epoch HTTP page: invalid mark with a numerically larger rev, and a valid "repair" of 180
    const old = run('fetchHistory(2, null, 59)')
    respond(requests[0], [{ time: 120, v: 'x' }, { time: 180, v: 'old-epoch' }], { epoch: 11, validity: [{ time: 120, rev: 999, valid: false }, { time: 180, rev: 999, valid: true }], invalid_times: [120] })
    const a = await old.catch(e => e)
    assert.equal(run('producerEpoch'), 22, 'incarnation not rolled back')
    assert.deepEqual(poison(run), [180], 'old-epoch invalid does not poison; old-epoch valid does not repair')
    assert.equal(a.foreignEpoch, true, "foreign page is rejected whole before any merge (no rows, flags or cursors)")
    // delayed old-epoch WS-shaped frame (e.g. buffered) also cannot repair
    run('liveFrame({epoch:11, rev:999, action:"append", bar:{time:180,v:"old"}})')
    assert.deepEqual(poison(run), [180])
    run('liveFrame({epoch:11, rev:999, action:"invalidate", invalid_time:60})')
    assert.deepEqual(poison(run), [180], 'foreign invalidation records nothing')
    run('liveFrame({epoch:22, rev:6, action:"replace_last", bar:{time:180,v:"repair"}})')
    assert.deepEqual(poison(run), [], 'current-epoch newer rev repairs')
})

test('validity H1: every proven valid observation fences older invalid observations (same epoch, with and without prior poison; previous epoch)', async () => {
    const { run, requests } = harness()
    run('setBars([{time:60},{time:120},{time:180}])')
    run('adoptConnectionEpoch({epoch:7}, 1)')
    // no poison ever: valid rev12 observed live
    run('liveFrame({epoch:7, rev:12, action:"replace_last", bar:{time:120,v:"r12"}})')
    let p = run('fetchHistory(2, null, 59)')
    respond(requests[0], [], { epoch: 7, validity: [{ time: 120, rev: 10, valid: false }] })
    await p
    assert.deepEqual(poison(run), [], 'delayed invalid rev10 after valid rev12 is fenced without prior poison')
    assert.ok(times(run).includes(120))
    // after poison deletion: poison rev5, repair rev12, then delayed invalid rev10
    run('liveFrame({epoch:7, rev:5, action:"invalidate", invalid_time:180})')
    p = run('fetchHistory(2, null, 59)')
    respond(requests[1], [{ time: 180, v: 'r12' }], { epoch: 7, validity: [{ time: 180, rev: 12, valid: true }] })
    await p
    assert.deepEqual(poison(run), [])
    run('liveFrame({epoch:7, rev:10, action:"invalidate", invalid_time:180})')
    assert.deepEqual(poison(run), [], 'repair proof survives poison deletion')
    // previous-epoch delayed invalid after restart does not poison either
    run('wsGeneration += 1; adoptConnectionEpoch({epoch:8}, 2)')
    run('liveFrame({epoch:7, rev:50, action:"invalidate", invalid_time:120})')
    assert.deepEqual(poison(run), [])
    // a genuinely newer invalidation still applies
    run('liveFrame({epoch:8, rev:1, action:"invalidate", invalid_time:120})')
    assert.deepEqual(poison(run), [120])
})

const vOf = (run, t) => run(`page.bars.find(b => b.time === ${t})?.v ?? null`)
test('admission A1: a held OLD-epoch VALID page row never overwrites a current-epoch row, nor fakes exhaustion', async () => {
    const { run, requests } = harness()
    run('setBars([{time:60,v:"a"},{time:120,v:"cur-120"}])')
    run('adoptConnectionEpoch({epoch:11}, 1)')
    run('wsGeneration += 1; adoptConnectionEpoch({epoch:22}, 2)')
    run('liveFrame({epoch:22, rev:3, action:"replace_last", bar:{time:120,v:"new-120"}})')
    const p = run('fetchHistory(2, null, 59)')
    respond(requests[0], [{ time: 60, v: 'old-60' }, { time: 120, v: 'old-120' }], { epoch: 11, has_more_before: false, has_more_after: false })
    const data = await p.catch(e => e)
    assert.equal(data.foreignEpoch, true, "foreign page rejected whole")
    assert.equal(data.name, "AbortError", "never surfaced as a page: no rows and no exhaustion flags applied")
    assert.equal(run('page.reachedStart'), false, 'no false exhaustion after applying the foreign page')
    assert.equal(vOf(run, 120), 'new-120')
    assert.equal(vOf(run, 60), 'a')
})

test('admission A2: a delayed OLDER same-epoch valid row (WS rev or unmarked DB row) cannot overwrite a newer proven row', async () => {
    const { run, requests } = harness()
    run('setBars([{time:60,v:"a"},{time:120,v:"seed"}])')
    run('adoptConnectionEpoch({epoch:7}, 1)')
    run('liveFrame({epoch:7, rev:12, action:"replace_last", bar:{time:120,v:"r12"}})')
    run('liveFrame({epoch:7, rev:10, action:"replace_last", bar:{time:120,v:"r10"}})')
    assert.equal(vOf(run, 120), 'r12', 'older live rev rejected')
    const p = run('fetchHistory(2, null, 59)')
    respond(requests[0], [{ time: 120, v: 'db-lag' }, { time: 60, v: 'a2' }], { epoch: 7 })
    const data = await p
    assert.deepEqual(data.bars.map(b => [b.time, b.v]), [[60, 'a2']], 'unmarked lagging DB row cannot overwrite proven r12')
    run('liveFrame({epoch:7, rev:13, action:"replace_last", bar:{time:120,v:"r13"}})')
    assert.equal(vOf(run, 120), 'r13', 'genuinely newer row still admitted')
})

test('admission A3: a foreign-epoch invalidation neither deletes a current valid row nor poisons', () => {
    const { run } = harness()
    run('setBars([{time:60,v:"a"},{time:120,v:"cur"}])')
    run('adoptConnectionEpoch({epoch:11}, 1)')
    run('wsGeneration += 1; adoptConnectionEpoch({epoch:22}, 2)')
    run('liveFrame({epoch:22, rev:4, action:"replace_last", bar:{time:120,v:"r4"}})')
    run('liveFrame({epoch:11, rev:99, action:"invalidate", invalid_time:120})')
    assert.deepEqual(times(run), [60, 120], 'rejected frame cannot delete')
    assert.equal(vOf(run, 120), 'r4')
    assert.deepEqual(poison(run), [])
})

test('admission A4: OLD-epoch validAuth does not suppress a CURRENT-epoch DB invalid fact', async () => {
    const { run, requests } = harness()
    run('setBars([{time:60,v:"a"},{time:120,v:"b"}])')
    run('adoptConnectionEpoch({epoch:11}, 1)')
    run('liveFrame({epoch:11, rev:40, action:"replace_last", bar:{time:120,v:"r40"}})')
    run('wsGeneration += 1; adoptConnectionEpoch({epoch:22}, 2)')
    const p = run('fetchHistory(2, null, 59)')
    respond(requests[0], [], { epoch: 22, invalid_times: [120] })
    await p
    assert.deepEqual(poison(run), [120], 'current-epoch DB invalid applies')
    assert.deepEqual(times(run), [60])
})

test('withdrawal B1: invalidateLocalAt applies the Rust withdrawal diff synchronously (policy: crates/browser-coordinator tests)', () => {
    const calls = []
    const ctx = vm.createContext({ Map, Object, localValues: new Map(), forEachRenderer: () => {},
        localCompute: { invalidate: times => { calls.push(times); return { cols: { 'p/sum|history': { set: [], del: [1200, 1260] } } } } } })
    vm.runInContext(section('let localValues = new Map()', 'const renderDeps').replace('let localValues = new Map()', ''), ctx)
    vm.runInContext(section('function invalidateLocalAt', 'function syncLocalCompute'), ctx)
    const run = code => vm.runInContext(code, ctx)
    run('localValues.set("p/sum|history", new Map([[1140, 1], [1200, 2], [1260, 3]]))')
    run('invalidateLocalAt([1200])')
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [[1200]])
    assert.deepEqual(JSON.parse(run('JSON.stringify([...localValues.get("p/sum|history").keys()])')), [1140], 'withdrawn before return')
    run('invalidateLocalAt([])')
    assert.equal(calls.length, 1, 'no-op invalidation makes no call')
})

const flush = () => new Promise(resolve => setImmediate(resolve))
test('validity P1 cursors: all-invalid pages advance by truthful coverage in loadMoreBefore/loadMoreAfter/catchUpHistory without false exhaustion', async () => {
    const { run, requests } = harness()
    run('setBars([{time:600},{time:660}]); page.confirmedTime = 660')
    // older: all-invalid page [480,540] with more before -> next request before=480 -> valid row 420
    let pending = run('loadMoreBefore()')
    respond(requests[0], [], { has_more_before: true, invalid_times: [540, 480], coverage_from: 480, coverage_to: 599 })
    await flush()
    assert.match(String(requests[1].url), /before=480/, 'cursor advanced by coverage_from, valid look-ahead not skipped')
    respond(requests[1], [{ time: 420 }], { has_more_before: false, coverage_to: 479 })
    await pending
    assert.deepEqual(times(run), [420, 600, 660])
    assert.equal(run('page.reachedStart'), true)
    // non-advancing coverage is an error, not a loop or exhaustion
    run('page.reachedStart = false')
    pending = run('loadMoreBefore()')
    respond(requests[2], [], { has_more_before: true, coverage_from: 420 })
    await pending
    assert.equal(run('page.reachedStart'), false, 'no false exhaustion')
    assert.equal(requests.length, 3, 'no infinite request loop')
    // newer: loadMoreAfter steps over [720,780] then gets 840
    pending = run('loadMoreAfter()')
    respond(requests[3], [], { has_more_after: true, invalid_times: [720, 780], coverage_from: 661, coverage_to: 780 })
    await flush()
    assert.match(String(requests[4].url), /after=780/)
    respond(requests[4], [{ time: 840 }], { has_more_after: false })
    await pending
    assert.ok(times(run).includes(840))
    // live catch-up: all-invalid tail with has_more_after -> continues; persistent cursor stays at the bar edge
    pending = run('catchUpHistory(wsGeneration, new Map())')
    assert.match(String(requests[5].url), /after=839/)
    respond(requests[5], [], { has_more_after: true, invalid_times: [900], coverage_to: 900 })
    await flush()
    assert.match(String(requests[6].url), /after=900/)
    respond(requests[6], [], { has_more_after: false })
    await pending
    assert.equal(run('page.newestTime'), 840, 'cursor not persisted past invalid buckets (later repair still fetched)')
})

test('validity: buffered invalidation during catch-up applies even at or below the closed cursor', async () => {
    const { run, requests } = harness()
    run('setBars([{time:60},{time:120}]); page.confirmedTime = 120')
    const pending = run('catchUpHistory(wsGeneration, new Map([[120, {series:"spot-v1", epoch:7, rev:7, action:"invalidate", invalid_time:120}]]))')
    respond(requests[0], [{ time: 120, v: 'page-predates-invalidation' }])
    assert.equal(await pending, true)
    assert.deepEqual(times(run), [60])
    assert.deepEqual(poison(run), [120])
})

test('validity: reload resets poison state (scope-bound)', () => {
    const { run } = harness()
    run('setBars([{time:60},{time:120}])')
    run('liveFrame({rev:2, action:"invalidate", invalid_time:120})')
    run('resetValidity()')
    assert.deepEqual(poison(run), [])
})

test('import picker imposes no accept filter (iOS greys out .wasm) and keeps click/single-file/reset/cancel/reselect semantics', () => {
    const from = source.indexOf('function createIndicatorMenu'), fn = source.slice(from, source.indexOf('\n}\n', from) + 3)
    const all = []
    const el = tag => {
        const e = { tagName: tag, className: '', attrs: {}, children: [], dataset: {}, style: {}, clicks: 0,
            setAttribute(k, v) { this.attrs[k] = String(v) }, getAttribute(k) { return this.attrs[k] ?? null },
            append(...c) { this.children.push(...c) }, replaceChildren(...c) { this.children = c },
            addEventListener() {}, querySelector() { return null }, querySelectorAll() { return [] },
            click() { this.clicks++ }, focus() {}, contains() { return false }, getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } } }
        all.push(e); return e
    }
    const ctx = { document: { createElement: el, addEventListener() {}, querySelectorAll() { return [] } }, window: {} }
    vm.createContext(ctx)
    vm.runInContext(`${fn}; this.createIndicatorMenu = createIndicatorMenu`, ctx)
    const imported = [], seen = []
    ctx.createIndicatorMenu({ container: el('div'), popup: Object.assign(el('div'), { id: 'm' }), onToggle() {}, onImport: f => { seen.push(input.value); imported.push(f) } })
    const input = all.find(e => e.type === 'file'), btn = all.find(e => /plugin-import-btn/.test(e.className))
    assert.ok(input && btn)
    assert.ok(!input.accept, `no accept filter, got ${JSON.stringify(input.accept)}`)
    assert.equal(input.getAttribute('accept'), null)                     // fake DOM does not reflect attr→prop
    assert.equal(input.multiple, undefined)
    assert.match(input.getAttribute('aria-label'), /\.wasm/); assert.match(btn.textContent, /\.wasm/)
    btn.onclick(); assert.equal(input.clicks, 1)                           // synchronous gesture → picker
    input.files = []; input.value = ''; input.onchange(); assert.deepEqual(imported, [])   // cancel: nothing
    const f = { name: 'x.wasm', type: '', size: 8 }
    for (let i = 0; i < 2; i++) {                                           // same file reselected twice
        input.files = [f]; input.value = 'C:\\fakepath\\x.wasm'; input.onchange()
        assert.equal(input.value, '')
    }
    assert.equal(imported.length, 2); assert.ok(imported.every(x => x === f))
    assert.deepEqual(seen, ["", ""])                                         // callback sees the reset (empty) value
})

// Book capability matrix on the REAL app catalog/predicate (moved from
// book-panel.test.mjs when the panel stopped owning a source list).
function bookCatalog() {
    const ctx = vm.createContext({})
    vm.runInContext(section('const CONFIG = {', 'const elements =') + '\n;globalThis.__x = { SOURCE_INSTRUMENTS, SOURCE_BOOK, bookCapable, validInstrument, fallback: Object.values(SOURCE_INSTRUMENTS).filter(fallbackSource) }', ctx)
    return ctx.__x
}
test('Book capability: all 14 configured keys; invalid/INTX/SOL/unknown fail closed', () => {
    const { SOURCE_INSTRUMENTS, bookCapable } = bookCatalog()
    const keys = []
    for (const market of ['spot', 'spot_usdc', 'usdm', 'usdm_usdc', 'coinm']) for (const symbol of ['BTC', 'ETH']) keys.push(['binance', market, symbol])
    for (const market of ['spot', 'usdc']) for (const symbol of ['BTC', 'ETH']) keys.push(['coinbase', market, symbol])
    assert.equal(keys.length, 14)
    assert.deepEqual(Object.keys(SOURCE_INSTRUMENTS).sort(), keys.map(k => k.join(':')).sort())
    for (const [exchange, market, symbol] of keys) assert.equal(bookCapable({ exchange, market, symbol }), true, `${exchange}/${market}/${symbol}`)
    const BTC = { exchange: 'binance', market: 'usdm', symbol: 'BTC' }
    for (const s of [{ ...BTC, exchange: 'coinbase' }, { ...BTC, exchange: 'coinbase', market: 'usdc', symbol: 'SOL' }, { ...BTC, exchange: 'coinbase', market: 'drb' }, { ...BTC, exchange: 'coinbase', market: 'intx' }, { ...BTC, exchange: 'coinbase', market: 'spot', symbol: 'SOL' }, { ...BTC, symbol: 'SOL' }, { ...BTC, market: 'coinm', symbol: 'SOL' }, { ...BTC, market: 'usdc' }, { ...BTC, exchange: 'bybit' }, {}, null, undefined])
        assert.equal(bookCapable(s), false, JSON.stringify(s))
})
test('Book capability is explicit: catalog membership alone does not grant it; metadata cannot grant it', () => {
    const { SOURCE_INSTRUMENTS, SOURCE_BOOK, bookCapable, validInstrument, fallback } = bookCatalog()
    const k = 'binance:usdm:BTC', src = { exchange: 'binance', market: 'usdm', symbol: 'BTC' }
    // Chart-only control: catalog present (meta-valid) with book=false or capability missing.
    SOURCE_BOOK[k] = false
    assert.ok(validInstrument(SOURCE_INSTRUMENTS[k]), 'still a valid chart source')
    assert.equal(bookCapable(src), false, 'book=false')
    delete SOURCE_BOOK[k]
    assert.equal(bookCapable(src), false, 'missing capability')
    SOURCE_BOOK[k] = 'yes'
    assert.equal(bookCapable(src), false, 'only literal true counts')
    SOURCE_BOOK[k] = true
    // New chart-only catalog entry without capability.
    SOURCE_INSTRUMENTS['binance:usdm:SOL'] = { ...SOURCE_INSTRUMENTS[k], symbol: 'SOL', native_symbol: 'SOLUSDT' }
    assert.equal(bookCapable({ ...src, symbol: 'SOL' }), false)
    delete SOURCE_INSTRUMENTS['binance:usdm:SOL']
    // Untrusted /meta item: extra book flag is ignored by validation and grants nothing.
    const intx = { ...SOURCE_INSTRUMENTS['coinbase:usdc:BTC'], market: 'intx', book: true, book_capable: true }
    assert.equal(validInstrument(intx), false)
    assert.equal(bookCapable(intx), false)
    assert.equal(validInstrument({ ...SOURCE_INSTRUMENTS[k], book: false }), true, 'wire validation unchanged by a UI flag')
    assert.equal(bookCapable({ ...src, book: false }), true, 'capability is page-owned, not metadata-owned')
    // USDC before/after hydration: offline fallback excludes USDC markets; capability is unchanged.
    assert.ok(!fallback.some(d => d.market.endsWith('_usdc')))
    assert.equal(fallback.length, 10)
    for (const symbol of ['BTC', 'ETH']) for (const market of ['spot_usdc', 'usdm_usdc']) {
        assert.equal(bookCapable({ exchange: 'binance', market, symbol }), true)
        assert.ok(validInstrument(SOURCE_INSTRUMENTS[`binance:${market}:${symbol}`]))
    }
})
test('chart-only (book=false) catalog source opens no Book socket through the real panel', async () => {
    const { SOURCE_BOOK, bookCapable } = bookCatalog()
    const { createBookPanel } = await import('../static/js/book-panel.js')
    const { createCoordinator } = await import('../static/wasm-host/host-bridge.js')
    const wasm = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || require('node:path').join(__dirname, '../static/wasm-host/cvd_browser_coordinator.wasm'))
    const run = async () => {
        const coord = await createCoordinator(wasm)
        const sockets = []
        class WS { constructor(u) { sockets.push(u) } close() {} }
        const panel = createBookPanel({ host: { load: async () => 1, disable() {}, compute: async () => '{}', supersede: () => 0 }, coord, container: null, bookSupported: bookCapable, wsUrl: s => `ws://x/book?${s.symbol}`, WebSocketImpl: WS, timers: { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} }, now: () => 0 })
        panel.setSource({ exchange: 'binance', market: 'usdm', symbol: 'BTC' })
        panel.setPlugins([{ id: 'orderbook', name: 'Order Book', bytes: new ArrayBuffer(8), params: {}, loadKey: 'a' }])
        await new Promise(r => setImmediate(r))
        return { sockets, state: panel.state().status.state }
    }
    SOURCE_BOOK['binance:usdm:BTC'] = false
    assert.deepEqual(await run(), { sockets: [], state: 'unsupported' })
    SOURCE_BOOK['binance:usdm:BTC'] = true
    assert.equal((await run()).sockets.length, 1, 'positive control opens one socket')
})

test('open Params form: metadata change updates only choice-option availability in place (value, unsaved edit, nodes kept)', () => {
    const from = source.indexOf('function createIndicatorMenu'), fn = source.slice(from, source.indexOf('\n}\n', from) + 3)
    const all = []
    const el = tag => {
        const e = { tagName: tag, className: '', attrs: {}, children: [], dataset: {}, style: {}, hidden: false,
            setAttribute(k, v) { this.attrs[k] = String(v) }, getAttribute(k) { return this.attrs[k] ?? null },
            append(...c) { this.children.push(...c) }, replaceChildren(...c) { this.children = c; this.replaced = (this.replaced ?? 0) + 1 },
            addEventListener() {}, querySelector() { return null }, querySelectorAll() { return [] },
            click() {}, focus() {}, contains() { return false }, getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } } }
        all.push(e); return e
    }
    const ctx = { document: { createElement: el, addEventListener() {}, querySelectorAll() { return [] } }, window: {} }
    vm.createContext(ctx)
    vm.runInContext(`${fn}; this.createIndicatorMenu = createIndicatorMenu`, ctx)
    const menu = ctx.createIndicatorMenu({ container: el('div'), popup: Object.assign(el('div'), { id: 'm' }), onToggle() {}, onImport() {}, onUninstall() {}, onParams() {} })
    const spec = { key: 'ticks', label: 'Tick group', type: 'choice', options: ['off', '1', '5', '10'] }
    const item = unavailable => ({ id: 'ob', name: 'Book', meta: '', title: 't', checked: true, disabled: false, fault: false,
        params: [{ ...spec, value: '5', ...(unavailable ? { unavailable } : {}) }, { key: 'rows', type: 'int', min: 1, max: 50, value: 20 }] })
    menu.render([item(null)], 1)
    const btn = all.find(e => e.dataset.action === 'params'); btn.onclick({})
    const panel = all.find(e => /plugin-menu-params/.test(e.className)); assert.equal(panel.hidden, false)
    const sel = all.find(e => e.tagName === 'select' && e.dataset.param === 'ticks'), num = all.find(e => e.dataset.param === 'rows')
    assert.equal(sel.value, '5'); assert.ok(sel.children.every(o => !o.disabled))
    sel.value = '10'; num.value = '33'                                      // unsaved edits
    const builds = panel.replaced, kids = panel.children
    const why = 'tick size loading…'
    menu.render([item({ 1: why, 5: why, 10: why })], 1)                    // source switched: loading
    assert.equal(panel.replaced, builds, 'no form rebuild'); assert.equal(panel.children, kids)
    assert.equal(sel.value, '10'); assert.equal(num.value, '33')
    for (const o of sel.children) assert.equal(!!o.disabled, o.value !== 'off', o.value)
    assert.equal(sel.children.find(o => o.value === '5').title, why)
    assert.match(sel.children.find(o => o.value === '5').textContent, /loading/)
    menu.render([item(null)], 1)                                            // metadata recovered
    assert.ok(sel.children.every(o => !o.disabled && !o.title && o.textContent === o.value && !('unavailable' in o.dataset)))
    assert.equal(sel.value, '10'); assert.equal(panel.replaced, builds)
})
