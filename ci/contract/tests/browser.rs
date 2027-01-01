// SPDX-License-Identifier: AGPL-3.0-only
mod browser_harness;
use browser_harness::{run_browser_checks, run_browser_checks_for_locale};
use std::{collections::BTreeSet, fs, path::Path};

const LOCALES: [&str; 9] = ["en", "zh-Hans", "hi", "es", "ar", "fr", "bn", "pt", "ru"];

fn placeholders(text: &str) -> BTreeSet<&str> {
    let mut result = BTreeSet::new();
    let mut remaining = text;
    while let Some(start) = remaining.find('{') {
        remaining = &remaining[start + 1..];
        let end = remaining
            .find('}')
            .expect("unterminated translation placeholder");
        let key = &remaining[..end];
        assert!(!key.is_empty() && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'));
        result.insert(key);
        remaining = &remaining[end + 1..];
    }
    assert!(
        !remaining.contains('}'),
        "unmatched translation placeholder"
    );
    result
}

#[test]
fn locale_catalogs_have_the_same_keys_and_placeholders() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui/web/locales");
    let read = |locale: &str| -> serde_json::Map<String, serde_json::Value> {
        serde_json::from_slice(&fs::read(root.join(format!("{locale}.json"))).unwrap()).unwrap()
    };
    let reference = read("en");
    for locale in LOCALES {
        let catalog = read(locale);
        assert_eq!(
            catalog.keys().collect::<BTreeSet<_>>(),
            reference.keys().collect(),
            "{locale} keys"
        );
        for (key, value) in &catalog {
            let translation = value.as_str().expect("translation must be a string");
            assert!(!translation.trim().is_empty(), "{locale} {key} is empty");
            assert_eq!(
                placeholders(translation),
                placeholders(reference[key].as_str().unwrap()),
                "{locale} {key} placeholders"
            );
        }
    }
}

#[test]
fn localized_dynamic_readings_and_errors_preserve_firmware_units() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      async function contract(){
        fixture={widgets:[{id:'status',title:'Fixture',source:{kind:'solution',id:'fw',name:'Firmware'},metrics:[{id:'hashrate',label:'Hashrate',value:120.5,unit:'custom-unit'}]}]};
        await load('summary');
        eq(get('rate').textContent,'120.5','value');
        eq(get('rate-unit').textContent,'custom-unit','firmware unit');
        fixture={error:{code:'data_unavailable',message:'raw backend text'}};
        await load('summary');
        eq(harnessMain.dataset.state,'error','state');
        eq(get('rate').textContent,'—','cleared reading');
        eq(get('connection-message').textContent,t('errorUnavailable'),'localized error');
        fixture={error:{code:'invalid_scenario',message:'raw backend text'}};
        await load('summary');
        eq(get('connection-message').textContent,t('errorInvalidScenario'),'localized invalid scenario');
        fixture={error:{code:'provider_busy',message:'Provider <busy>'}};
        await load('summary');
        eq(get('connection-message').textContent,'Provider <busy>','opaque provider message');
        fixture={error:{code:'provider_busy',message:'   '}};
        await load('summary');
        eq(get('connection-message').textContent,t('errorUnavailable'),'missing provider message');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    for locale in LOCALES {
        run_browser_checks_for_locale(checks, locale);
    }
}

#[test]
fn board_support_catalog_confirms_the_target_only_after_guest_boot() {
    run_browser_checks(
        r#"
      globalThis.result='pending';
      harnessMain.dataset.view='components';
      const update={revision:'2',release:'120',digest:'target',canApply:true,canReboot:false};
      let snapshot={bootId:'old-boot',installed:{revision:'1',digest:'old'},phase:'available',update};
      globalThis.fetch=async()=>({ok:true,status:200,json:async()=>snapshot});
      function eq(actual,expected,label){if(actual!==expected)throw new Error(label+': '+actual)}
      async function contract(){
        await loadBoardSupport();
        eq(get('board-support-installed').textContent,'1','installed');
        eq(get('board-support-target').textContent,'2','offered');
        eq(get('board-support-action').dataset.action,'apply','install action');
        snapshot.phase='stop_mining'; update.canApply=false;
        await loadBoardSupport();
        eq(get('board-support-action').hidden,true,'reboot blocked while mining');
        eq(get('board-support-status').textContent,t('updateStopMining'),'stop mining notice');
        snapshot.phase='reboot_required'; update.canReboot=true;
        await loadBoardSupport();
        eq(get('board-support-installed').textContent,'1','verified NAND stays pending');
        eq(get('board-support-action').dataset.action,'reboot','reboot action');
        boardSupportReboot={bootId:'old-boot',targetDigest:'target',deadline:Date.now()+10000};
        await loadBoardSupport();
        eq(get('board-support-status').textContent,t('updateRebooting'),'same boot is not confirmation');
        snapshot={bootId:'new-boot',installed:{revision:'2',digest:'target'},phase:'current'};
        await loadBoardSupport();
        eq(get('board-support-installed').textContent,'2','confirmed installed');
        eq(get('board-support-status').textContent,t('updateBootConfirmed'),'new boot confirmation');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#,
    );
}

#[test]
fn original_assets_render_observations_and_clear_errors() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      function flatten(node){return [node,...node.children.flatMap(flatten)]}
      async function contract(){
        fixture={widgets:[{id:'status',title:'Miner',source:{kind:'solution',id:'fw',name:'Firmware'},metrics:[
          {id:'hashrate',label:'Hashrate',value:120.5,unit:firmwareReferenceUnit},
          {id:'max-chip-temperature',label:'Chip temperature',value:67,unit:'°C'},
          {id:'board-temperature-max',label:'Board temperature',value:64,unit:'°C'}]}]};
        await load('summary'); eq(get('rate').textContent,'120.5','rate'); eq(get('rate-unit').textContent,firmwareReferenceUnit,'rate unit');
        eq(get('temperature').textContent,'67','chip temperature'); eq(get('temperature-unit').textContent,'°C','chip unit');
        eq(flatten(get('summary-widgets')).some(n=>n.dataset.metric==='board-temperature-max'),true,'board stays separate');
        fixture.widgets[0].metrics=[{id:'hashrate',label:'Hashrate',value:0.42,unit:firmwareUnits.megaSolPerSecond}];
        await load('summary'); eq(get('rate').textContent,'0.42','dynamic rate'); eq(get('rate-unit').textContent,firmwareUnits.megaSolPerSecond,'dynamic unit');
        fixture.widgets[0].metrics=[{id:'hashrate',label:'Hashrate',value:5,unit:''}];
        await load('summary'); eq(get('rate').textContent,'—','missing unit'); eq(get('rate-unit').hidden,true,'hide unit');
        fixture={widgets:[]}; await load('summary'); eq(get('rate').textContent,'—','empty'); eq(get('temperature').textContent,'—','empty chip');
        fixture={widgets:[{id:'status',title:'Miner',source:{kind:'solution',id:'fw',name:'Firmware'},metrics:[{id:'hashrate',label:'Hashrate',value:37,unit:firmwareUnits.solPerSecond}]}]};
        await load('summary'); eq(get('rate').textContent,'37','restored rate');
        eq(get('rate-unit').textContent,firmwareUnits.solPerSecond,'restored unit');
        fixture={error:{message:'unavailable'}}; await load('summary'); eq(harnessMain.dataset.state,'error','source error'); eq(get('rate').textContent,'—','error clears');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    run_browser_checks(checks);
}

#[test]
fn summary_and_hashboard_counts_do_not_depend_on_response_order() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      const summary={widgets:[{id:'status',title:'Miner',source:{kind:'solution',id:'fw',name:'Firmware'},metrics:[
        {id:'hashboard-count',label:'Boards',value:3}, {id:'chip-count',label:'Chips',value:9}]}]};
      const topology={adapter:{id:'a',name:'Adapter'},schema:{fields:[],chipFields:[]},boards:[
        {id:'one',label:'One',values:{},chips:[{id:'a',label:'A',values:{}},{id:'b',label:'B',values:{}}]}]};
      let summaryResponse=summary, boardResponse=topology;
      globalThis.fetch=async url=>{const body=String(url.pathname).includes('hashboards')?boardResponse:summaryResponse;return {ok:!body.error,json:async()=>body}};
      async function contract(){
        await load('hashboards'); await load('summary');
        eq(get('overview-board-count').textContent,'3','summary wins after topology');
        eq(get('overview-chip-count').textContent,t('chipCount',{count:'9'}),'summary chips');
        await load('summary'); await load('hashboards');
        eq(get('overview-board-count').textContent,'3','summary wins before topology');
        eq(get('overview-chip-count').textContent,t('chipCount',{count:'9'}),'order-independent chips');
        eq(get('board-connect-note').hidden,true,'real boards hide aggregate note');
        boardResponse={boards:[]}; await load('hashboards');
        eq(get('board-connect-note').hidden,false,'aggregates expose note');
        eq(get('board-connect-note').textContent,t('aggregateBoardData'),'aggregate-only explanation');
        eq(get('board-topology').hidden,false,'aggregate topology visible');
        eq(get('board-topology').textContent,t('boardTopology',{boards:'3',chips:'9'}),'aggregate topology values');
        boardResponse={error:{code:'data_unavailable'}}; await load('hashboards');
        eq(get('overview-board-count').textContent,'3','board failure preserves aggregate');
        eq(get('board-connect-note').hidden,false,'board failure keeps aggregate note');
        eq(get('connection-notice').classList.contains('hidden'),false,'board failure visible');
        summaryResponse={widgets:[{id:'status',title:'Miner',source:{kind:'solution',id:'fw',name:'Firmware'},metrics:[{id:'hashboard-count',label:'Boards',value:0}]}]};
        await load('summary');
        eq(get('overview-board-count').textContent,'0','zero aggregate is present');
        eq(get('board-connect-note').hidden,false,'one aggregate shows note');
        eq(get('board-topology').hidden,true,'partial aggregate hides topology');
        summaryResponse={widgets:[]}; await load('summary');
        eq(get('overview-board-count').textContent,'—','all sources empty');
        eq(get('overview-chip-count').textContent,'','all chip sources empty');
        boardResponse=topology; await load('hashboards');
        eq(get('overview-board-count').textContent,'1','topology fallback');
        eq(get('overview-chip-count').textContent,t('chipCount',{count:'2'}),'topology chip fallback');
        summaryResponse={error:{code:'data_unavailable'}}; await load('summary');
        eq(get('overview-board-count').textContent,'1','summary failure preserves topology');
        boardResponse={boards:[]}; await load('hashboards');
        eq(get('overview-board-count').textContent,'—','failure and empty clear');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    run_browser_checks(checks);
}

#[test]
fn original_overview_navigation_opens_closes_and_preserves_query() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      async function contract(){
        const toggle=get('overview-nav-toggle'), list=get('una-nav-overview');
        eq(list.hidden,true,'initially closed'); toggle.click();
        eq(list.hidden,false,'open'); eq(toggle.getAttribute('aria-expanded'),'true','expanded');
        toggle.click(); eq(list.hidden,true,'close'); eq(toggle.getAttribute('aria-expanded'),'false','collapsed');
        toggle.click(); get('section-navigation').dispatch('keydown',{key:'Escape'});
        eq(list.hidden,true,'escape closes'); eq(document.activeElement,toggle,'escape restores focus');
        restoreView(); eq(navLinks[0].getAttribute('aria-current'),'page','summary active');
        const event={target:navLinks[1],button:0,preventDefault(){this.defaultPrevented=true}};
        for(const fn of docEvents.click)fn(event);
        eq(location.pathname,'/overview/hashboards','boards path');
        eq(location.search,'?scenario=empty&lang=ar','query preserved');
        eq(navLinks[1].getAttribute('aria-current'),'page','boards active');
        eq(navLinks[0].getAttribute('aria-current'),null,'summary inactive');
        await Promise.resolve();
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    run_browser_checks(checks);
}

#[test]
fn pool_readings_are_projected_and_cleared_without_leaking_stale_values() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      function content(node){return [node.textContent,...node.children.flatMap(content)].join(' ')}
      const pool={id:'pool-connection',title:'Pool',source:{kind:'solution',id:'fw',name:'Firmware'},metrics:[
        {id:'pool-state',label:'State',value:'connected'},
        {id:'pool-current-method',label:'Method',value:'Stratum'},
        {id:'pool-current-endpoint',label:'Endpoint',value:'stratum+tcp://primary.pool.invalid:3333'},
        {id:'pool-current-worker',label:'Worker',value:'demo-worker'},
        {id:'pool-next-method',label:'Next method',value:'Stratum'},
        {id:'pool-next-endpoint',label:'Next endpoint',value:'stratum+tcp://backup.pool.invalid:3333'},
        {id:'pool-next-worker',label:'Next worker',value:'demo-backup'}]};
      async function contract(){
        fixture={widgets:[pool]}; await load('summary');
        eq(get('overview-pool').hidden,false,'pool visible');
        eq(get('overview-pool-live-section').hidden,false,'current visible');
        eq(get('overview-pool-next-section').hidden,false,'next visible');
        const current=content(get('overview-pool-live')), next=content(get('overview-pool-next'));
        for(const value of ['Stratum','stratum+tcp://primary.pool.invalid:3333','demo-worker'])
          eq(current.includes(value),true,'current '+value);
        for(const value of ['Stratum','stratum+tcp://backup.pool.invalid:3333','demo-backup'])
          eq(next.includes(value),true,'next '+value);
        fixture={widgets:[]}; await load('summary');
        eq(get('overview-pool').hidden,true,'empty hides pool');
        eq(content(get('overview-pool-live')).includes('primary.pool.invalid'),false,'empty clears current');
        fixture={widgets:[pool]}; await load('summary');
        fixture={error:{code:'data_unavailable'}}; await load('summary');
        eq(get('overview-pool').hidden,true,'error hides pool');
        eq(content(get('overview-pool-next')).includes('backup.pool.invalid'),false,'error clears next');
        fixture={widgets:[pool,pool]}; await load('summary');
        eq(get('overview-pool').hidden,true,'ambiguous providers not projected');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    for locale in LOCALES {
        run_browser_checks_for_locale(checks, locale);
    }
}

#[test]
fn history_uses_source_timestamps_and_breaks_lines_at_gaps_and_unit_changes() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      const now=Date.now();
      Date.now=()=>now;
      const widget=metrics=>({id:'overview',title:'Miner',source:{kind:'solution',id:'fw',name:'Firmware'},metrics});
      const sample=(age,rateUnit='kSol/s')=>({widgets:[widget([
        {id:'observed-at',value:new Date(now-age).toISOString()},
        {id:'hashrate',value:120,unit:rateUnit},
        {id:'max-chip-temperature',value:67,unit:'°C'}])]});
      const lines=()=>get('history-chart').children.filter(n=>n.getAttribute('class')==='chart-line');
      const path=()=>lines()[0]?.getAttribute('d')??'';
      async function contract(){
        fixture={widgets:[widget([{id:'hashrate',value:1,unit:'kSol/s'}]),
          {id:'other',source:{kind:'plugin',id:'other',name:'Other'},metrics:[{id:'observed-at',value:new Date(now-200000).toISOString()}]}]};
        await load('summary'); eq(lines().length,0,'another widget timestamp cannot authorize a sample');
        fixture=sample(180000);await load('summary');
        eq(path().includes('M'),true,'first observed point');
        eq(get('summary-widgets').children.length,0,'observation metadata is not a public card');
        fixture=sample(170000);await load('summary');
        eq(path().includes('L'),true,'adjacent points connect');
        fixture={widgets:[]};await load('summary');
        fixture=sample(150000);await load('summary');
        eq((path().match(/M/g)||[]).length,2,'empty observation breaks line');
        fixture={error:{code:'data_unavailable'}};await load('summary');
        eq(get('history-range').textContent.includes(t('historyLastKnown')),true,'unavailable marks last known history');
        fixture=sample(130000);await load('summary');
        eq((path().match(/M/g)||[]).length,3,'unavailable observation breaks line');
        const before=path();fixture=sample(140000);await load('summary');
        eq(path(),before,'older timestamp does not replace history');
        fixture=sample(50000);await load('summary');
        eq((path().match(/M/g)||[]).length,4,'long observation gap breaks line');
        get('chart-rate').click();eq(get('chart-rate').getAttribute('aria-pressed'),'true','rate selected');
        fixture=sample(40000,'Sol/s');await load('summary');
        eq(path().includes('L'),false,'new unit does not connect to old unit');
        eq(get('chart-legend').children.length,1,'single current-unit legend');
        get('history-window').value='5';get('history-window').dispatch('change');
        eq(lines().length,1,'window change retains matching readings');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    run_browser_checks(checks);
}

#[test]
fn pool_slot_password_does_not_shift_when_earlier_slot_is_cleared() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      async function contract(){
        // 1. Background 401 sets poolConfigAuthRequired without throwing
        globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { code: 'authentication_required' } }) });
        await loadPoolConfig();
        eq(poolConfigAuthRequired, true, '401 sets auth required');
        eq(poolConfigAvailable, false, '401 keeps config hidden');

        // 2. Load two pools both with existing passwords
        let posted = null;
        globalThis.fetch = async (path, opts) => {
          if (opts?.method === 'POST') {
            posted = JSON.parse(opts.body);
            return { ok: true, status: 200, json: async () => ({ revision: 2, pools: posted.pools.map(p => ({ url: p.url, worker: p.worker, password_set: true })) }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              revision: 1,
              pools: [
                { url: 'stratum+tcp://pool0.example:3333', worker: 'w0', password_set: true },
                { url: 'stratum+tcp://pool1.example:3333', worker: 'w1', password_set: true }
              ]
            })
          };
        };
        await loadPoolConfig();
        eq(poolConfigAvailable, true, 'loaded pool config');

        // Clear slot 0, leave slot 1 password blank: must refuse silent cross-slot password shift
        get('pool-url-0').value = '';
        get('pool-worker-0').value = '';
        get('pool-password-0').value = '';
        get('pool-password-1').value = '';
        await savePoolConfig();
        eq(posted, null, 'must not post shifted slot with omitted password');
        eq(get('pools-save-message').textContent, t('poolsValidationError'), 'validation message shown');

        // Providing an explicit password for shifted slot 1 succeeds with explicit password
        get('pool-password-1').value = 'new-secret';
        await savePoolConfig();
        eq(posted.pools.length, 1, 'one shifted pool submitted');
        eq(posted.pools[0].url, 'stratum+tcp://pool1.example:3333', 'slot 1 promoted');
        eq(posted.pools[0].password, 'new-secret', 'explicit password sent');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    run_browser_checks(checks);
}

#[test]
fn v1_parity_boards_status_pool_latency_model_and_cooldown_stop() {
    let checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      function content(node){return [node.textContent,...node.children.flatMap(content)].join(' ')}
      async function contract(){
        // 1. Summary consumes pool-latency-ms, exact device-model, firmware-version, and mining status
        fixture={widgets:[
          {id:'system',title:'System',source:{kind:'solution',id:'sys',name:'System'},metrics:[
            {id:'device-model',label:'Model',value:'Antminer Z15 family'},
            {id:'firmware-version',label:'Version',value:'2.0.0-rc.10'}
          ]},
          {id:'operating-profile',title:'Miner',source:{kind:'solution',id:'fw',name:'Driver'},metrics:[
            {id:'device-model',label:'Model',value:'Antminer Z15e'},
            {id:'operating-state',label:'State',value:'mining'}
          ]},
          {id:'pool-connection',title:'Pool',source:{kind:'solution',id:'fw',name:'Driver'},metrics:[
            {id:'pool-state',label:'State',value:'connected'},
            {id:'pool-current-method',label:'Method',value:'Stratum'},
            {id:'pool-current-endpoint',label:'Endpoint',value:'stratum+tcp://pool.example:3333'},
            {id:'pool-current-worker',label:'Worker',value:'w1'},
            {id:'pool-difficulty',label:'Diff',value:512},
            {id:'pool-latency-ms',label:'Pool latency',value:144.1,unit:'ms'}
          ]}
        ]};
        await load('summary');
        eq(get('device-model').textContent,'Antminer Z15e','exact model wins over family');
        eq(get('sidebar-firmware-version').textContent,' · 2.0.0-rc.10','sidebar firmware version');
        eq(content(get('overview-pool-live')).includes('144 ms'),true,'latency in pool card');
        eq(get('summary-widgets').children.length,0,'pool-latency-ms does not leak stray widget');
        eq(lastTelemetryState,'mining','mining state recorded for status pill');
        eq(get('device-status').classList.contains('warning'),false,'mining status pill is green');

        // 2. Hashboards: trust chip.values.status='ok' despite hw_errors > 0, 1-based labels, 8-col table, popover
        const hb={
          adapter:{id:'z15',name:'Antminer Z15 family'},
          schema:{
            fields:[{id:'temperature',label:'Temp',unit:'°C'},{id:'hashrate',label:'Hashrate',unit:'Sol/s'}],
            chipFields:[
              {id:'status',label:'Status'},{id:'warning',label:'Warning'},
              {id:'temperature',label:'Chip temp',unit:'°C'},{id:'local_temp_c',label:'Local',unit:'°C'},
              {id:'frequency_mhz',label:'Freq',unit:'MHz'},{id:'valid_solutions',label:'Valid'},
              {id:'valid_hour',label:'1h'},{id:'hw_errors',label:'HW'}
            ]
          },
          boards:[{
            id:'b0',label:'Board 1',values:{temperature:72,hashrate:122300,hw_errors:12},
            chips:[
              {id:'c0',label:'Chip 0',values:{status:'ok',warning:'',temperature:70,local_temp_c:49,frequency_mhz:850,valid_solutions:500,valid_hour:120,hw_errors:5}},
              {id:'c64',label:'Chip 64',values:{status:'ok',warning:'',temperature:71,local_temp_c:50,frequency_mhz:850,valid_solutions:510,valid_hour:125,hw_errors:7}},
              {id:'c128',label:'Chip 128',values:{status:'warning',warning:'Chip temperature high',temperature:82,local_temp_c:55,frequency_mhz:850,valid_solutions:400,valid_hour:90,hw_errors:0}}
            ]
          }]
        };
        globalThis.fetch=async()=>({ok:true,status:200,json:async()=>hb});
        await load('hashboards');
        eq(get('hashboard-cards').hidden,true,'table hides duplicate board cards');
        eq(get('chip-table-heading').children.length,7,'exact 7 columns without HW errors');
        eq(get('chip-table').children.length,3,'3 chip rows');
        eq(get('chip-table').children[0].children[0].textContent,'Board 1 · Chip 1','1-based chip 1');
        eq(get('chip-table').children[1].children[0].textContent,'Board 1 · Chip 2','1-based chip 2');
        eq(get('chip-table').children[2].children[0].textContent,'Board 1 · Chip 3','1-based chip 3');
        eq(getChipAnomalyAlerts().length,1,'only backend warning chip alerts (not ok chips with hw_errors)');
        eq(content(get('board-cards')).includes('HW '),false,'overview board card omits HW badge clutter');
        eq(content(get('board-cards')).includes('122.3 kSol/s'),true,'overview board card shows kSol/s');
        // Click chip 1 pill -> opens floating popover with local sensor
        const boardCard=get('hashboard-schematic-grid').children[0];
        const chip1Pill=boardCard.children[2].children[0];
        eq(chip1Pill.children[1].textContent,'1','schematic pill shows 1-based index');
        chip1Pill.dispatch('click',{button:0,stopPropagation(){}});
        eq(get('chip-popover').hidden,false,'popover opens on click');
        eq(get('chip-popover-title').textContent,'Board 1 · Chip 1','popover title');
        eq(get('chip-popover-temp').textContent,'70 °C','popover chip temp');
        eq(get('chip-popover-local').textContent,'49 °C','popover local temp');
        eq(get('chip-popover-local-row').hidden,false,'popover local row visible');

        // 3. Cooldown stop sends cooldown_secs: 300
        globalThis.crypto={getRandomValues(arr){arr.fill(0xab);return arr}};
        let applyBody=null;
        globalThis.fetch=async(url,opts)=>{
          if(opts?.method==='POST'){applyBody=JSON.parse(opts.body);return {ok:true,status:202,json:async()=>({state:'pending'})}}
          return {ok:true,status:200,json:async()=>({revision:4,profiles:[{id:'0'.repeat(32),name:'Eco'}],selected:'0'.repeat(32),applied:'0'.repeat(32),state:'mining',canSelect:true,canStart:false,canStop:true})};
        };
        await loadOperating();
        eq(get('header-stop-controls').hidden,false,'split stop visible while mining');
        get('stop-miner-cooldown').click();
        await Promise.resolve();
        eq(applyBody.action,'stop','cooldown action');
        eq(applyBody.cooldown_secs,300,'cooldown_secs forwarded');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    run_browser_checks(checks);
}

#[test]
fn localized_warnings_drop_hw_errors_and_pool_builders_and_profiles_editor_work() {
    let ru_checks = r#"
      globalThis.result='pending';
      function eq(a,b,where){if(a!==b)throw new Error(where+': '+a+' !== '+b)}
      async function contract(){
        // 1. JSON-encoded warning_codes scalar string, native array, and legacy English fallback
        const jsonScalar = JSON.stringify([
          { code: 'output_below_peers', valid: 162, median: 313 },
          { code: 'elevated_hw_errors', percent: 51 }
        ]);
        eq(
          localizeWarningReason(jsonScalar, ''),
          'Выход решений ниже соседей (162 при медиане 313)',
          'json scalar warning_codes localized and hw errors dropped'
        );
        eq(
          localizeWarningReason(null, 'Solution output below peers (162 vs median 313); Elevated HW errors (51%)'),
          'Выход решений ниже соседей (162 при медиане 313)',
          'legacy English warning localized and hw errors dropped'
        );
        eq(
          localizeWarningReason([{ code: 'chip_temp_high', temp_c: 83.5 }], ''),
          'Высокая температура чипа (83.5 °C)',
          'native array chip_temp_high localized'
        );
        eq(
          localizeWarningReason(null, 'Temperature delta +9.5 °C; No valid solutions'),
          'Разброс температуры по плате (+9.5 °C); Нет валидных решений',
          'delta and no solutions localized'
        );
        eq(
          localizeWarningReason(null, 'Elevated HW errors (51%)'),
          '',
          'hw-error-only warning resolves to empty'
        );

        // 2. Hashboards analyzeChips drops HW-error-only warnings & localizes JSON-string warning_codes
        const hb = {
          adapter: { id: 'z15', name: 'Antminer Z15e' },
          schema: { fields: [], chipFields: [] },
          boards: [{
            id: 'b0', label: 'Board 1', values: { temperature: 70, hashrate: 100000 },
            chips: [
              { id: 'c0', label: 'Chip 0', values: { status: 'warning', warning: 'Elevated HW errors (51%)', temperature: 65, frequency_mhz: 850, valid_solutions: 100, valid_hour: 50, hw_errors: 105 } },
              { id: 'c64', label: 'Chip 64', values: { status: 'warning', warning_codes: jsonScalar, warning: 'Solution output below peers (162 vs median 313); Elevated HW errors (51%)', temperature: 68, frequency_mhz: 850, valid_solutions: 162, valid_hour: 40, hw_errors: 170 } }
            ]
          }]
        };
        globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => hb });
        await load('hashboards');
        const anomalies = getChipAnomalyAlerts();
        eq(anomalies.length, 1, 'hw-error-only chip demoted to ok');
        eq(anomalies[0].message, 'Выход решений ниже соседей (162 при медиане 313)', 'chip anomaly localized in Russian');
        eq(anomalies[0].message.includes('Elevated HW'), false, 'zero English HW text');

        // 3. collectActiveAlerts localizes backend alerts and last_error
        authState = 'authenticated';
        authStatus = {
          last_error: 'Fan tachometer cutoff',
          alerts: [
            { id: 'a1', code: 'board_temp_delta', params: { delta_c: 12 }, severity: 'warning' },
            { id: 'a2', message: 'Elevated HW errors (44%)', severity: 'warning' }
          ]
        };
        const alerts = collectActiveAlerts();
        eq(alerts.some(a => a.message === 'Остановка по защите вентиляторов'), true, 'last_error localized');
        eq(alerts.some(a => a.message === 'Разброс температуры по плате (+12 °C)'), true, 'structured alert localized');
        eq(alerts.some(a => a.message.includes('Elevated HW')), false, 'hw alert filtered out');

        // 4. UNA Pool & UNA Proxy builders generate canonical unahash.com slots
        get('una-pool-region').value = 'eu';
        get('una-pool-payout').value = 'solo';
        get('una-pool-address').value = 't1TestAddr123';
        get('una-pool-worker').value = 'rig7';
        applyUnaPoolBuilder();
        eq(get('pool-url-0').value, 'stratum+tcp://eu-pool.unahash.com:3333', 'una pool primary EU');
        eq(get('pool-url-1').value, 'stratum+tcp://ru-pool.unahash.com:3333', 'una pool failover 1 RU');
        eq(get('pool-url-2').value, 'stratum+tcp://us-pool.unahash.com:3333', 'una pool failover 2 US');
        eq(get('pool-worker-0').value, 'solo.t1TestAddr123.rig7', 'una pool solo login');
        eq(get('pool-worker-2').value, 'solo.t1TestAddr123.rig7', 'una pool login copied to slot 3');

        get('una-proxy-region').value = 'ru';
        get('una-proxy-upstream').value = 'viabtc';
        get('una-proxy-account').value = 'myacct';
        get('una-proxy-worker').value = 'z15e';
        applyUnaProxyBuilder();
        eq(get('pool-url-0').value, 'wss://ru-pool.unahash.com:443/zec/proxy/viabtc', 'una proxy primary RU');
        eq(get('pool-url-1').value, 'wss://eu-pool.unahash.com:443/zec/proxy/viabtc', 'una proxy failover 1 EU');
        eq(get('pool-url-2').value, 'wss://us-pool.unahash.com:443/zec/proxy/viabtc', 'una proxy failover 2 US');
        eq(get('pool-worker-0').value, 'proxy.viabtc.myacct.z15e', 'una proxy login');

        get('custom-proxy-endpoint').value = 'my-proxy.example.com:443';
        get('custom-proxy-alias-select').value = 'kryptex';
        get('custom-proxy-account').value = 'user42';
        get('custom-proxy-worker').value = 'rig1';
        applyCustomProxyBuilder();
        eq(get('pool-url-0').value, 'wss://my-proxy.example.com:443/zec/proxy/kryptex', 'custom proxy WSS URL');
        eq(get('pool-worker-0').value, 'proxy.kryptex.user42.rig1', 'custom proxy login');

        const bootSummary = formatLastTriggerSummary({ unix: 4, kind: 'boot_autostart', action: 'start', outcome: 'ok' }, 180);
        eq(bootSummary.includes('1970'), false, 'boot trigger avoids 1970 timestamp');
        eq(bootSummary.includes('При загрузке'), true, 'boot trigger shows localized on-boot label');

        // 5. Profiles full settings editor loads, toggles boot_autostart, and saves new profile
        let postedSettings = null;
        globalThis.fetch = async (url, opts) => {
          if (url === '/api/v1/operating/settings' && opts?.method === 'POST') {
            postedSettings = JSON.parse(opts.body);
            return {
              ok: true,
              status: 200,
              json: async () => ({
                revision: postedSettings.expected_revision + 1,
                settings: postedSettings.settings,
                profile_ids: { Eco: '0'.repeat(32), 'Perf 850': '1'.repeat(32) },
                state: 'stopped',
                voltage_available: false,
                can_edit: true
              })
            };
          }
          if (url === '/api/v1/operating/settings') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                revision: 3,
                settings: {
                  templates: [{ name: 'Eco', frequency_mhz: 600, board_mhz: [null, null, null], chip_mhz: [[null, null, null], [null, null, null], [null, null, null]], fan_percent: null }],
                  selected: 'Eco',
                  boot_autostart: true,
                  schedule: { enabled: false },
                  on_mining_stopped: { enabled: false }
                },
                profile_ids: { Eco: '0'.repeat(32) },
                state: 'stopped',
                voltage_available: false,
                can_edit: true
              })
            };
          }
          return { ok: true, status: 200, json: async () => ({ revision: 4, profiles: [], state: 'stopped', canSelect: true, canStart: true, canStop: false }) };
        };
        await loadOperatingSettings();
        eq(get('op-boot-autostart').checked, true, 'autostart loaded');
        eq(get('op-profile-list').children.length, 1, '1 template rendered');
        openProfileEditor(null, false);
        eq(get('profile-editor-card').hidden, false, 'editor opened');
        eq(get('profile-edit-voltage-row').hidden, true, 'voltage hidden when unavailable');
        get('profile-edit-name').value = 'Perf 850';
        get('profile-edit-freq').value = '850';
        get('profile-edit-board-1').value = '800';
        get('profile-edit-fan-auto').checked = true;
        await saveProfileFromEditor();
        eq(postedSettings.expected_revision, 3, 'expected_revision sent');
        eq(postedSettings.settings.templates.length, 2, 'new template appended');
        eq(postedSettings.settings.templates[1].board_mhz[1], 800, 'board 2 override preserved');
        eq(postedSettings.settings.schedule.enabled, false, 'schedule preserved on round-trip');
        eq(get('profile-editor-card').hidden, true, 'editor closed after save');

        // 6. Mobile dropdown submenus open per group and close on Escape
        openMobileGroupMenu('hardware', get('una-toggle'));
        eq(get('una-menu').hidden, false, 'mobile menu opened for hardware');
        eq(get('una-menu-title').textContent, 'Оборудование', 'mobile menu title localized');
        closeMobileMenu(false);
        eq(get('una-menu').hidden, true, 'mobile menu closed');
      }
      contract().then(()=>{globalThis.result='ok'},e=>{globalThis.result=String(e)});
    "#;
    run_browser_checks_for_locale(ru_checks, "ru");
}

#[test]
fn una_catalog_localization_and_ota_nand_channel_reapply_ui() {
    let ru_checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      function flatten(node) { return [node, ...(node.children || []).flatMap(flatten)]; }
      async function contract() {
        harnessMain.dataset.view = 'components';
        window.confirm = () => true;

        let channelPost = null;
        let applyPost = null;
        let bsSnapshot = {
          bootId: '98aa5e1c-e6bd-4f39-859d-4d82c46b2aac',
          installed: { id: 'z15e-zynq7000', revision: '11', digest: 'sha256:' + 'a'.repeat(64) },
          osVersion: '2.0.0-rc.11',
          channel: 'rc',
          availableChannels: ['stable', 'rc'],
          feedHost: 'hub.unahash.com',
          mining: true,
          phase: 'current',
          progress: { phase: 'idle', release: null, downloadedBytes: 0, totalBytes: 20826886, error: null },
          nand: {
            target_device: '/dev/mtd1',
            partitions: [
              { device: '/dev/mtd0', name: 'boot', size_bytes: 16777216, erasesize_bytes: 131072, is_ota_target: false },
              { device: '/dev/mtd1', name: 'ramdisk', size_bytes: 33554432, erasesize_bytes: 131072, is_ota_target: true }
            ],
            staged_release: null,
            staged_verified: false
          },
          latest: {
            revision: '11',
            release: '11',
            version: '2.0.0-rc.11',
            digest: 'sha256:' + 'a'.repeat(64),
            sha256: 'b'.repeat(64),
            sizeBytes: 20826886,
            channel: 'rc',
            isCurrent: true,
            canApply: false,
            canReboot: false
          }
        };

        const solutionsPayload = {
          solutions: [
            {
              id: 'ssh-service',
              kind: 'service',
              enabled: true,
              running: true,
              summary: 'RAW ENGLISH SSH SUMMARY SHOULD NEVER APPEAR',
              meta: { port: 22, authorized_keys: 2, password_auth: true }
            },
            {
              id: 'telemetry-metrics',
              kind: 'solution',
              enabled: true,
              summary: 'RAW ENGLISH TELEMETRY SUMMARY SHOULD NEVER APPEAR',
              meta: { history_points: 240 }
            },
            {
              id: 'debug-diagnostics',
              kind: 'solution',
              enabled: true,
              summary: 'RAW ENGLISH DEBUG SUMMARY SHOULD NEVER APPEAR',
              meta: { active_boards: 3 }
            }
          ]
        };

        globalThis.fetch = async (url, opts) => {
          const href = String(url);
          if (href === '/api/v1/catalog/board-support/channel' && opts?.method === 'POST') {
            channelPost = JSON.parse(opts.body);
            bsSnapshot = {
              ...bsSnapshot,
              channel: channelPost.channel,
              mining: false,
              phase: 'current',
              latest: { ...bsSnapshot.latest, channel: channelPost.channel, canApply: true }
            };
            return { ok: true, status: 200, json: async () => bsSnapshot };
          }
          if (href === '/api/v1/catalog/board-support/apply' && opts?.method === 'POST') {
            applyPost = JSON.parse(opts.body);
            return { ok: true, status: 202, json: async () => ({ phase: 'downloading' }) };
          }
          if (href.startsWith('/api/v1/catalog/board-support')) {
            return { ok: true, status: 200, json: async () => bsSnapshot };
          }
          if (href.startsWith('/api/v1/catalog/solutions')) {
            return { ok: true, status: 200, json: async () => solutionsPayload };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        };

        await loadBoardSupport(false);
        eq(get('board-support-installed').textContent, '2.0.0-rc.11', 'osVersion displayed');
        eq(get('board-support-target').textContent, '2.0.0-rc.11', 'latest version displayed');
        eq(get('os-mining-guard').hidden, false, 'mining guard visible while mining');
        eq(get('board-support-reapply').hidden, false, 'reapply visible on current');
        eq(get('board-support-reapply').disabled, true, 'reapply disabled while mining');
        eq(get('nand-storage-card').hidden, false, 'nand card visible');
        eq(get('nand-partitions-body').children.length, 2, '2 nand partitions rendered');
        eq(get('una-hero-os-version').textContent, '2.0.0-rc.11', 'hero shows osVersion');

        // Switch channel to stable
        await switchBoardSupportChannel('stable');
        eq(channelPost.channel, 'stable', 'channel switch posted');
        eq(get('os-mining-guard').hidden, true, 'mining guard hidden when idle');
        eq(get('board-support-reapply').disabled, false, 'reapply enabled when idle');

        // Trigger explicit NAND reapply
        await reapplyBoardSupport();
        eq(applyPost.forceReapply, true, 'forceReapply posted');
        eq(applyPost.release, '11', 'release posted');

        // Load catalog solutions and verify Russian localization (zero raw English summary leak)
        await loadCatalogSolutions(false);
        const gridText = flatten(get('catalog-solutions-grid')).map(n => n.textContent || '').join(' ');
        eq(gridText.includes('RAW ENGLISH'), false, 'no raw English summary leaked in catalog');
        eq(get('una-overview-ssh-summary').textContent.includes('RAW ENGLISH'), false, 'no raw English summary in overview');
        eq(get('una-overview-telemetry-summary').textContent.includes('240'), true, 'localized telemetry points rendered');
        eq(get('una-overview-debug-summary').textContent.includes('3'), true, 'localized debug boards rendered');
        eq(get('una-hero-modules').textContent, '3 / 3 активны', 'hero modules count localized');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks_for_locale(ru_checks, "ru");
}

#[test]
fn profile_scheduler_ui_loads_validates_and_saves_rules_while_mining() {
    let ru_checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      async function contract() {
        harnessMain.dataset.view = 'schedule';
        let posted = null;
        const initialSettings = {
          revision: 7,
          state: 'mining',
          voltage_available: false,
          can_edit: true,
          scheduler_available: true,
          clock_synced: false,
          device_time_unix: 1798725600,
          last_trigger: {
            unix: 1798722000,
            kind: 'weekly',
            action: 'select_profile',
            target: 'Eco',
            outcome: 'ok'
          },
          profile_ids: { Eco: '0'.repeat(32), Boost: '1'.repeat(32) },
          settings: {
            templates: [
              { name: 'Eco', frequency_mhz: 550, board_mhz: [null, null, null], chip_mhz: [[null, null, null], [null, null, null], [null, null, null]] },
              { name: 'Boost', frequency_mhz: 800, board_mhz: [null, null, null], chip_mhz: [[null, null, null], [null, null, null], [null, null, null]] }
            ],
            selected: 'Eco',
            boot_autostart: true,
            schedule: { enabled: false, utc_offset_minutes: 180, rules: [] },
            on_mining_stopped: { enabled: false, profile: 'Eco' }
          }
        };

        globalThis.fetch = async (url, opts) => {
          const href = String(url);
          if (href.startsWith('/api/v1/operating/settings') && opts?.method === 'POST') {
            posted = JSON.parse(opts.body);
            return {
              ok: true,
              status: 200,
              json: async () => ({ ...initialSettings, revision: posted.expected_revision + 1, settings: posted.settings })
            };
          }
          if (href.startsWith('/api/v1/operating/settings')) {
            return { ok: true, status: 200, json: async () => initialSettings };
          }
          if (href.startsWith('/api/v1/pools')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                revision: 2,
                pools: [],
                presets: [{ id: 'preset-eu', name: 'EU Pool', pools: [] }]
              })
            };
          }
          return { ok: true, status: 200, json: async () => ({ revision: 8, profiles: [], state: 'mining' }) };
        };

        await loadPoolConfig(false);
        await loadOperatingSettings(false);
        eq(get('schedule-ntp-warning').hidden, false, 'ntp warning shown when unsynced');
        eq(get('schedule-zone').value, '+03:00', 'utc offset formatted');
        eq(get('schedule-selected-profile').textContent, 'Eco', 'selected profile shown');
        eq(get('schedule-last-trigger').textContent.includes('Переключить профиль (Eco)'), true, 'last trigger localized');
        eq(get('schedule-rules-count').textContent, '0 / 16', 'empty rules count');

        // Reject invalid UTC offset
        scheduleDraft.zoneText = '+25:00';
        await saveSchedule();
        eq(posted, null, 'invalid utc offset blocked save');
        eq(get('schedule-save-message').textContent, t('scheduleErrInvalidZone'), 'invalid zone message');

        // Add weekly + calendar rules, enable schedule & on_mining_stopped, and save while mining
        scheduleDraft.enabled = true;
        scheduleDraft.zoneText = '+03:00';
        addScheduleRule();
        scheduleDraft.rules[0].action = 'select_profile';
        scheduleDraft.rules[0].profile = 'Boost';
        scheduleDraft.rules[0].restart_if_mining = true;
        addScheduleRule();
        scheduleDraft.rules[1].kind = 'calendar';
        scheduleDraft.rules[1].date = '12-31';
        scheduleDraft.rules[1].time = '07:00';
        scheduleDraft.rules[1].action = 'select_pool';
        scheduleDraft.rules[1].pool = 'preset-eu';
        scheduleDraft.on_mining_stopped.enabled = true;
        scheduleDraft.on_mining_stopped.profile = 'Eco';
        renderScheduleView();
        eq(get('schedule-priority-hint').hidden, false, 'priority hint visible with 2 rules');

        await saveSchedule();
        eq(posted.expected_revision, 7, 'expected_revision sent');
        eq(posted.settings.schedule.enabled, true, 'schedule enabled saved');
        eq(posted.settings.schedule.utc_offset_minutes, 180, 'utc offset saved');
        eq(posted.settings.schedule.rules.length, 2, '2 rules saved');
        eq(posted.settings.schedule.rules[0].restart_if_mining, true, 'restart_if_mining saved');
        eq(posted.settings.schedule.rules[1].date, '12-31', 'calendar date saved');
        eq(posted.settings.schedule.rules[1].pool, 'preset-eu', 'pool preset saved');
        eq(posted.settings.on_mining_stopped.enabled, true, 'on_mining_stopped enabled saved');
        eq(get('schedule-save-message').textContent, t('scheduleSaved'), 'saved confirmation shown');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks_for_locale(ru_checks, "ru");
}

#[test]
fn stabilization_and_scanner_1mhz_ui_work_with_per_board_ladders_and_400_passthrough() {
    let ru_checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      async function contract() {
        // 1. Stabilization view: load, inspect live status, edit per-board overrides, protect dirty state on poll, save while mining
        harnessMain.dataset.view = 'stabilization';
        let postedStab = null;
        let pollCount = 0;
        const stabPayload = () => ({
          available: true,
          mining_active: true,
          active_profile_name: '1',
          selected_profile_name: '1',
          emergency_chip_c: 100,
          emergency_pcb_c: 80,
          board_count: 3,
          profiles: [
            {
              name: '1',
              frequency_mhz: 850,
              board_mhz: [840, null, null],
              stabilization: {
                enabled: true,
                recover_below_c: 80,
                throttle_from_c: 85,
                fast_throttle_from_c: 90,
                step_down_mhz: 10,
                step_down_interval_secs: 15,
                fast_heat_stop_secs: 15,
                recover_hold_secs: 120,
                recover_step_mhz: 25,
                min_freq_mhz: 500,
                throttle_neighbors_on_sustained_heat: true,
                safe_frequencies_mhz: [850, 825],
                board_overrides: {}
              }
            }
          ],
          scanner_working_freqs: {
            global: [850, 845, 840],
            '1': [840, 815, 780],
            '2': [845, 840],
            '3': [850, 825]
          },
          status: {
            running: true,
            reductions: pollCount,
            restorations: 1,
            chips: [
              {
                board: 1,
                chip: 1,
                chip_addr: 0,
                original_mhz: 850,
                target_mhz: 825,
                pll_mhz: 825,
                temperature_c: 86.5,
                phase: 'throttling',
                reason: 'soft_temp',
                safe_ladder_active: true,
                last_change_unix: 1798738000
              }
            ],
            events: [
              {
                timestamp_unix: 1798737900,
                board: 1,
                chip: 1,
                temp_c: 86.0,
                from_mhz: 850,
                to_mhz: 825,
                kind: 'throttle',
                reason: 'soft_temp'
              },
              {
                timestamp_unix: 1798738050,
                board: 1,
                chip: 1,
                temp_c: 78.5,
                from_mhz: 825,
                to_mhz: 850,
                kind: 'recover',
                reason: 'cool_recover'
              }
            ]
          }
        });

        globalThis.fetch = async (url, opts) => {
          const href = String(url);
          if (href.startsWith('/api/v1/stabilization') && opts?.method === 'POST') {
            postedStab = JSON.parse(opts.body);
            const next = stabPayload();
            next.live_applied = true;
            next.profiles[0].stabilization = postedStab.stabilization;
            return { ok: true, status: 200, json: async () => next };
          }
          if (href.startsWith('/api/v1/stabilization')) {
            pollCount += 1;
            return { ok: true, status: 200, json: async () => stabPayload() };
          }
          if (href === '/api/v1/scanner/status') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                state: 'idle',
                capabilities: { family: 'z15e', board_count: 3, freq_min_mhz: 400, freq_max_mhz: 900, voltage_supported: false }
              })
            };
          }
          if (href === '/api/v1/scanner/start' && opts?.method === 'POST') {
            return {
              ok: false,
              status: 400,
              json: async () => ({ error: 'Too many scan steps (201, max 128)' })
            };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        };

        await loadStabilization(false);
        eq(get('stab-workspace').hidden, false, 'stabilization workspace visible');
        eq(get('stab-emergency-note').textContent.includes('100'), true, 'chip cutoff rendered');
        eq(get('stab-emergency-note').textContent.includes('80'), true, 'pcb cutoff rendered');
        eq(get('stab-mining-pill').textContent, t('stabMiningActive'), 'mining pill active');
        eq(get('stab-chips-body').children.length, 1, 'chip row rendered');
        eq(get('stab-events-body').children.length, 2, '2 event rows rendered');
        eq(get('stab-events-body').children[0].children[4].textContent.includes(t('stabEventRecover')), true, 'newest event first');

        // Enable custom override for Board 1 and import from scanner
        const b1Toggle = get('stab-board-override-1');
        b1Toggle.checked = true;
        b1Toggle.dispatch('change');
        get('stab-board-scanner-1').click();
        const b1Throttle = get('stab-board-1-throttle_from_c');
        b1Throttle.value = '83';
        b1Throttle.dispatch('input');
        eq(stabDirty, true, 'form marked dirty after edit');
        eq(get('stab-board-badge-1').textContent.includes('840'), true, 'board 1 summary shows ladder');

        // Background 5s poll updates live counters without clobbering dirty edits
        await loadStabilization(false);
        eq(get('stab-counters').textContent.includes('2'), true, 'live counter updated on poll');
        eq(stabDraft.board_overrides['1'].throttle_from_c, 83, 'dirty board override preserved on poll');

        // Save while mining
        await saveStabilization();
        eq(postedStab.profile_name, '1', 'saved profile_name');
        eq(postedStab.stabilization.board_overrides['1'].throttle_from_c, 83, 'saved board 1 throttle_from_c');
        eq(postedStab.stabilization.board_overrides['1'].safe_frequencies_mhz.join(','), '840,815,780', 'saved board 1 scanner ladder');
        eq(get('stab-save-message').textContent, t('stabSavedLive'), 'live saved message shown');
        eq(stabDirty, false, 'dirty flag cleared after save');

        // 2. Scanner 1 MHz UX, >128 steps warning, and 400 error message passthrough
        harnessMain.dataset.view = 'scanner';
        await loadScannerStatus(false);
        get('scanner-freq-min').value = '600';
        get('scanner-freq-max').value = '800';
        get('scanner-freq-step').value = '1';
        get('scanner-step-duration').value = '15';
        get('scanner-max-temp').value = '80';
        get('scanner-fan-auto').checked = true;
        updateScannerEstimate();
        eq(get('scanner-estimate').textContent.includes('201'), true, 'estimate warns on >128 steps');
        eq(get('scanner-estimate').classList.contains('scanner-estimate-warning'), true, 'warning class applied');

        await startScanner({ preventDefault() {} });
        eq(get('scanner-action-message').textContent, 'Too many scan steps (201, max 128)', 'scanner 400 error message passed through');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks_for_locale(ru_checks, "ru");
}

#[test]
fn composable_profiles_freq_presets_power_events_and_cross_links_work() {
    let ru_checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      async function contract() {
        harnessMain.dataset.view = 'profiles';
        let lastOperatingPost = null;
        let lastStabPost = null;
        let opRevision = 12;
        let opState = {
          revision: opRevision,
          state: 'mining',
          voltage_available: false,
          can_edit: true,
          scheduler_available: true,
          clock_synced: true,
          device_time_unix: 1798738000,
          profile_ids: { '1': '0'.repeat(32) },
          frequency_presets: [
            {
              id: 'freq-max-850',
              name: 'Максимум 850',
              frequency_mhz: 850,
              board_mhz: [null, 840, null],
              chip_mhz: [[null, null, null], [null, 835, null], [null, null, null]],
              fan_percent: null,
              voltage_mv: null
            }
          ],
          stabilization_presets: [
            {
              id: 'stab-std',
              name: 'Стандарт 80/85/90',
              config: { enabled: true, recover_below_c: 80, throttle_from_c: 85, fast_throttle_from_c: 90 }
            }
          ],
          pool_presets: [
            { id: 'pool-kryptex', name: 'Kryptex Proxy', primary_url: 'wss://eu.unahash.com:443', active: true }
          ],
          settings: {
            frequency_presets: [
              {
                id: 'freq-max-850',
                name: 'Максимум 850',
                frequency_mhz: 850,
                board_mhz: [null, 840, null],
                chip_mhz: [[null, null, null], [null, 835, null], [null, null, null]],
                fan_percent: null,
                voltage_mv: null
              }
            ],
            stabilization_presets: [
              {
                id: 'stab-std',
                name: 'Стандарт 80/85/90',
                config: { enabled: true, recover_below_c: 80, throttle_from_c: 85, fast_throttle_from_c: 90 }
              }
            ],
            templates: [
              {
                name: '1',
                frequency_preset_id: 'freq-max-850',
                pool_preset_id: 'pool-kryptex',
                stabilization_preset_id: 'stab-std',
                frequency_mhz: 850,
                board_mhz: [null, 840, null],
                chip_mhz: [[null, null, null], [null, 835, null], [null, null, null]],
                fan_percent: null,
                stabilization: { enabled: true, recover_below_c: 80, throttle_from_c: 85, fast_throttle_from_c: 90 }
              }
            ],
            selected: '1',
            boot_autostart: true,
            schedule: { enabled: true, utc_offset_minutes: 180, rules: [{ enabled: true, kind: 'weekly', minute: 600, days: [true, true, true, true, true, true, true], action: 'stop' }] },
            on_mining_stopped: { enabled: false, profile: '1' }
          }
        };

        let stabState = {
          available: true,
          mining_active: true,
          active_profile_name: '1',
          selected_profile_name: '1',
          emergency_chip_c: 100,
          emergency_pcb_c: 80,
          board_count: 3,
          stabilization_presets: [
            {
              id: 'stab-std',
              name: 'Стандарт 80/85/90',
              config: { enabled: true, recover_below_c: 80, throttle_from_c: 85, fast_throttle_from_c: 90, step_down_mhz: 10, step_down_interval_secs: 15, fast_heat_stop_secs: 15, recover_hold_secs: 120, recover_step_mhz: 25, min_freq_mhz: 500, throttle_neighbors_on_sustained_heat: true, safe_frequencies_mhz: [], board_overrides: {} }
            }
          ],
          profiles: [
            {
              name: '1',
              frequency_mhz: 850,
              board_mhz: [null, null, null],
              stabilization_preset_id: 'stab-std',
              stabilization: { enabled: true, recover_below_c: 80, throttle_from_c: 85, fast_throttle_from_c: 90, step_down_mhz: 10, step_down_interval_secs: 15, fast_heat_stop_secs: 15, recover_hold_secs: 120, recover_step_mhz: 25, min_freq_mhz: 500, throttle_neighbors_on_sustained_heat: true, safe_frequencies_mhz: [], board_overrides: {} }
            }
          ],
          scanner_working_freqs: {},
          status: { running: true, reductions: 0, restorations: 0, chips: [], events: [] }
        };

        globalThis.fetch = async (url, opts) => {
          const href = String(url);
          if (href.startsWith('/api/v1/operating/settings') && opts?.method === 'POST') {
            lastOperatingPost = JSON.parse(opts.body);
            opRevision += 1;
            opState = {
              ...opState,
              revision: opRevision,
              frequency_presets: lastOperatingPost.settings.frequency_presets ?? opState.frequency_presets,
              settings: lastOperatingPost.settings
            };
            return { ok: true, status: 200, json: async () => opState };
          }
          if (href.startsWith('/api/v1/operating/settings')) {
            return { ok: true, status: 200, json: async () => opState };
          }
          if (href.startsWith('/api/v1/pools')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                revision: 4,
                pools: [],
                active_preset_id: 'pool-kryptex',
                presets: [{ id: 'pool-kryptex', name: 'Kryptex Proxy', pools: [{ url: 'wss://eu.unahash.com:443', worker: 'w1' }] }],
                linked_profiles: { 'pool-kryptex': ['1'] }
              })
            };
          }
          if (href.startsWith('/api/v1/stabilization') && opts?.method === 'POST') {
            lastStabPost = JSON.parse(opts.body);
            if (lastStabPost.action === 'save_preset') {
              stabState = {
                ...stabState,
                stabilization_presets: [...stabState.stabilization_presets.filter(p => p.id !== lastStabPost.preset.id), lastStabPost.preset]
              };
            }
            return { ok: true, status: 200, json: async () => stabState };
          }
          if (href.startsWith('/api/v1/stabilization')) {
            return { ok: true, status: 200, json: async () => stabState };
          }
          return { ok: true, status: 200, json: async () => ({ revision: opRevision, profiles: [], state: 'mining' }) };
        };

        // 1. Load Profiles + Pools & verify 3 entity chips + Pool linked_profiles badge + Schedule read-only summary
        await loadPoolConfig(false);
        await loadOperatingSettings(false);
        const profileCard = get('op-profile-list').children[0];
        const entityStrip = profileCard.children[1];
        eq(entityStrip.children.length, 3, '3 entity link chips rendered on profile card');
        eq(entityStrip.children[0].textContent.includes('Максимум 850'), true, 'freq preset chip rendered');
        eq(entityStrip.children[1].textContent.includes('Kryptex Proxy'), true, 'pool preset chip rendered');
        eq(entityStrip.children[2].textContent.includes('Стандарт 80/85/90'), true, 'stab preset chip rendered');
        eq(get('schedule-boot-summary').textContent, t('stabOptionOn'), 'schedule shows read-only boot autostart');
        const poolRow = get('pools-presets-list').children[0];
        eq(poolRow.children[0].children[0].children.some(c => c.textContent.includes('1')), true, 'pool row renders linked_profiles badge');

        // 2. Save Power & Stop Events directly in Profiles without clobbering schedule rules
        powerEventsDraft.boot_autostart = false;
        powerEventsDraft.stop_enabled = true;
        powerEventsDraft.stop_profile = '1';
        await savePowerEvents();
        eq(lastOperatingPost.settings.boot_autostart, false, 'boot_autostart saved from Profiles');
        eq(lastOperatingPost.settings.on_mining_stopped.enabled, true, 'on_mining_stopped saved from Profiles');
        eq(lastOperatingPost.settings.schedule.rules.length, 1, 'schedule rules preserved');
        eq(get('profiles-power-message').textContent, t('profilesPowerSaved'), 'power saved message shown');

        // 3. Create a new Frequency Preset in dedicated manager
        setProfilesPanel('freq-presets');
        eq(get('profiles-tab-freq-presets').hidden, false, 'freq presets tab visible');
        openFreqPresetEditor(null, false);
        get('freq-preset-edit-name').value = 'Ночной 650';
        get('freq-preset-edit-freq').value = '650';
        get('freq-preset-fan-auto').checked = true;
        await saveFreqPresetFromEditor();
        eq(lastOperatingPost.settings.frequency_presets.length, 2, 'new frequency preset saved');

        // 4. Composable Profile Editor creates a profile linked to presets
        setProfilesPanel('list');
        openProfileEditor(null, false);
        get('profile-edit-name').value = 'Ночной';
        get('profile-edit-freq-preset').value = 'freq-max-850';
        get('profile-edit-pool-preset').value = 'pool-kryptex';
        get('profile-edit-stab-preset').value = 'stab-std';
        await saveProfileFromEditor();
        const savedNight = lastOperatingPost.settings.templates.find(item => item.name === 'Ночной');
        eq(savedNight.frequency_preset_id, 'freq-max-850', 'linked frequency_preset_id');
        eq(savedNight.pool_preset_id, 'pool-kryptex', 'linked pool_preset_id');
        eq(savedNight.stabilization_preset_id, 'stab-std', 'linked stabilization_preset_id');

        // 5. Stabilization presets card renders & saves a new preset
        harnessMain.dataset.view = 'stabilization';
        await loadStabilization(false);
        eq(get('stab-presets-list').children.length, 1, '1 stabilization preset pill rendered');
        get('stab-new-preset-name').value = 'Летний 75/80/85';
        await saveAsNewStabPreset();
        eq(lastStabPost.action, 'save_preset', 'save_preset action sent');
        eq(lastStabPost.preset.name, 'Летний 75/80/85', 'new stab preset name sent');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks_for_locale(ru_checks, "ru");
}

#[test]
fn overview_power_kpi_power_chart_smartlife_fields_and_nand_cleanup_work() {
    let ru_checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      async function contract() {
        // 1. Overview Power KPI card + Power chart mode from telemetry/history
        harnessMain.dataset.view = 'summary';
        const nowSec = Math.floor(Date.now() / 1000);
        renderSummary({
          observedAt: new Date().toISOString(),
          widgets: [{
            id: 'mining',
            title: 'Mining',
            source: { kind: 'solution', id: 'fw', name: 'Firmware' },
            metrics: [
              { id: 'hashrate', label: 'Hashrate', value: 267.5, unit: 'kSol/s' },
              { id: 'max-chip-temperature', label: 'Temp', value: 71, unit: '°C' }
            ]
          }]
        });
        eq(get('metric-power-card').hidden, true, 'power KPI card hidden when no plug');
        eq(get('chart-mode-power').hidden, true, 'power chart mode hidden when no plug');

        overviewHistory.ingestTelemetryHistory({
          power_meter: {
            available: true,
            source: 'smartlife',
            watts: 1578.4,
            voltage_v: 218.8,
            current_a: 7.198,
            kwh_today: 2.62
          },
          local_history: [
            { ts_unix: nowSec - 120, max_temp_c: 70, hashrate_sol_s: 267500, power_w: 1550 },
            { ts_unix: nowSec - 60, max_temp_c: 71, hashrate_sol_s: 267500, power_w: 1578 }
          ]
        }, '1h');
        eq(get('metric-power-card').hidden, false, 'power KPI card visible when plug reports watts');
        eq(get('overview-metrics-strip').classList.contains('has-power'), true, '4-col strip class toggled');
        eq(get('metric-power-source').textContent, 'Smart Life', 'power source tag rendered');
        eq(get('metric-power-note').textContent.includes('5.9'), true, 'live J/kSol computed');
        eq(get('metric-power-note').textContent.includes('219'), true, 'voltage rendered');
        eq(get('metric-power-note').textContent.includes('2.62'), true, 'kwh_today rendered');
        eq(get('chart-mode-power').hidden, false, 'power chart mode button visible');

        get('chart-mode-power').click();
        eq(overviewHistory.getMode(), 'power', 'switched chart to power mode');
        eq(get('chart-subtitle').textContent, t('historyPower'), 'power chart subtitle updated');

        // 2. Smart Life status fields (kwh_today, switch_on, ambient_temp_c) + Installed row summary + Save enabled:true
        let savedSmartlifePayload = null;
        let cleanupPosted = false;
        let bsState = {
          bootId: 'boot-test-1',
          installed: { id: 'z15e-zynq7000', revision: '14', digest: 'sha256:abc' },
          phase: 'current',
          channel: 'rc',
          osVersion: '0.1.0-rc.14',
          nand: {
            target_device: '/dev/mtd1',
            boot_source: 'sd',
            nand_flashed: false,
            partitions: [],
            config_storage: {
              mount_path: '/config',
              device: '/dev/mtd2',
              total_bytes: 8388608,
              used_bytes: 5452595,
              free_bytes: 2936013,
              una_bytes: 7680,
              legacy_bytes: 2202009,
              legacy_files: [{ name: 'bmminer.conf', size_bytes: 4096 }],
              files: [{ name: 'operating.json', size_bytes: 2048 }]
            }
          }
        };

        globalThis.fetch = async (url, opts) => {
          const href = String(url);
          if (href.startsWith('/api/v1/catalog/solutions') && opts?.method === 'POST') {
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
          }
          if (href.startsWith('/api/v1/catalog/solutions')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                solutions: [
                  {
                    id: 'smartlife',
                    installed: true,
                    enabled: true,
                    meta: { watts: 1578.4, voltage_v: 218.8, current_a: 7.198, connected: true }
                  }
                ]
              })
            };
          }
          if (href.startsWith('/api/v1/smartlife/status')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                connected: true,
                watts: 1578.4,
                voltage_v: 218.8,
                current_a: 7.198,
                kwh_today: 2.62,
                switch_on: true,
                ambient_temp_c: 27.4
              })
            };
          }
          if (href.startsWith('/api/v1/smartlife/settings') && opts?.method === 'POST') {
            savedSmartlifePayload = JSON.parse(opts.body);
            return { ok: true, status: 200, json: async () => ({ ...savedSmartlifePayload, configured: true, connected: true, watts: 1578.4 }) };
          }
          if (href.startsWith('/api/v1/smartlife/settings')) {
            return { ok: true, status: 200, json: async () => ({ region: 'eu', client_id: 'cid1', device_id: 'dev1', client_secret_set: true, enabled: true }) };
          }
          if (href === '/api/v1/catalog/board-support/cleanup-stock' && opts?.method === 'POST') {
            cleanupPosted = true;
            bsState = {
              ...bsState,
              nand: {
                ...bsState.nand,
                boot_source: 'nand',
                nand_flashed: true,
                config_storage: { ...bsState.nand.config_storage, legacy_bytes: 0, legacy_files: [] }
              }
            };
            return { ok: true, status: 200, json: async () => ({ removed_files: ['bmminer.conf'], freed_bytes: 2202009 }) };
          }
          if (href.startsWith('/api/v1/catalog/board-support')) {
            return { ok: true, status: 200, json: async () => bsState };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        };

        const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
        await loadCatalogSolutions(false);
        get('una-ov-smartlife-config-btn').click();
        await flush();
        eq(get('una-overview-smartlife-summary').textContent.includes('1578'), true, 'installed smartlife row shows watts');
        eq(get('una-overview-smartlife-summary').textContent.includes('219'), true, 'installed smartlife row shows voltage');
        eq(get('smartlife-live-today').textContent.includes('2.62'), true, 'smartlife dialog reads kwh_today');
        eq(get('smartlife-live-extra').textContent.includes('27.4'), true, 'smartlife dialog reads ambient_temp_c');
        eq(get('smartlife-live-extra').textContent.includes(t('smartlifeRelayOn')), true, 'smartlife dialog reads switch_on');

        get('smartlife-client-id').value = 'cid1';
        get('smartlife-device-id').value = 'dev1';
        get('smartlife-config-form').dispatch('submit');
        await flush();
        eq(savedSmartlifePayload.enabled, true, 'smartlife save sends enabled:true');

        // 3. NAND boot-source badges (RAM -> NAND after cleanup), UNA config usage, and stock cleanup
        await loadBoardSupport(false);
        eq(get('una-hero-nand-badge').textContent, t('nandBadgeRamOnly'), 'hero badge shows RAM not flashed');
        eq(get('nand-boot-source-badge').textContent, t('nandBadgeRamOnly'), 'nand card badge shows RAM not flashed');
        eq(get('una-hero-flash-nand-btn').hidden, false, 'flash NAND button shown for RAM boot');
        eq(get('nand-una-config-usage').hidden, false, 'UNA config usage shown');
        eq(get('nand-legacy-cleanup-box').hidden, false, 'legacy cleanup box shown');

        get('nand-cleanup-stock-btn').click();
        eq(get('nand-cleanup-confirm-wrap').hidden, false, 'inline confirm revealed');
        await cleanupStockNandConfig();
        eq(cleanupPosted, true, 'cleanup-stock POST sent');
        eq(get('una-hero-nand-badge').textContent, t('nandBadgeFlashed', { device: '/dev/mtd1' }), 'hero badge shows Flashed to NAND');
        eq(get('nand-legacy-cleanup-box').hidden, true, 'legacy box hidden after cleanup');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks_for_locale(ru_checks, "ru");
}

#[test]
fn scanner_live_debug_panel_sweep_chart_expandable_rows_and_delete() {
    let ru_checks = r#"
      function eq(a, b, label) {
        if (a !== b) throw new Error(`${label}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
      }
      function findAll(el, pred, out = []) {
        if (!el) return out;
        if (pred(el)) out.push(el);
        for (const ch of el.children ?? []) findAll(ch, pred, out);
        return out;
      }
      function collectText(el) {
        if (!el) return '';
        let out = el.textContent || '';
        for (const ch of el.children ?? []) out += ' ' + collectText(ch);
        return out;
      }
      async function contract() {
        const makeTab = m => { const b = new Element(); b.dataset.chartMetric = m; return b; };
        get('scanner-live-chart-tabs').replaceChildren(
          makeTab('hashrate'), makeTab('efficiency'), makeTab('power'), makeTab('temp')
        );
        get('scanner-detail-chart-tabs').replaceChildren(
          makeTab('hashrate'), makeTab('efficiency'), makeTab('power'), makeTab('temp')
        );
        bindScanner();

        const boardsSample = [
          {
            board: 1, hashrate_ksol: 96.1, max_temp_c: 70.0, pcb_temp_c: 54.0,
            valid_solutions: 54, hw_errors: 0,
            chips: [
              { chip: 1, pll_mhz: 821, temp_c: 69.0, valid_solutions: 18, hw_errors: 0 },
              { chip: 2, pll_mhz: 821, temp_c: 70.0, valid_solutions: 18, hw_errors: 0 },
              { chip: 3, pll_mhz: 821, temp_c: 68.0, valid_solutions: 18, hw_errors: 2 }
            ]
          },
          {
            board: 2, hashrate_ksol: 94.5, max_temp_c: 72.0, pcb_temp_c: 55.0,
            valid_solutions: 50, hw_errors: 1,
            chips: [{ chip: 1, pll_mhz: 821, temp_c: 72.0, valid_solutions: 50, hw_errors: 1 }]
          }
        ];
        const stepsSample = [
          {
            index: 0, freq_mhz: 820, voltage_mv: 840, duration_secs: 60,
            avg_hashrate_ksol: 250.4, power_w: 1510, efficiency_j_per_ksol: 6.03,
            max_temp_c: 70.5, accepted_shares: 10, rejected_shares: 0,
            valid_solutions: 140, hw_errors: 1, status: 'ok',
            boards: boardsSample
          },
          {
            index: 1, freq_mhz: 821, voltage_mv: 841, duration_secs: 60,
            avg_hashrate_ksol: 254.2, power_w: 1524, efficiency_j_per_ksol: 5.99,
            max_temp_c: 72.0, accepted_shares: 12, rejected_shares: 0,
            valid_solutions: 148, hw_errors: 2, status: 'ok',
            boards: boardsSample
          }
        ];
        const runningStatus = {
          state: 'running',
          capabilities: {
            family: 'z15', board_count: 3, freq_min_mhz: 450, freq_max_mhz: 900,
            default_step_mhz: 1, voltage_supported: true, voltage_min_mv: 800, voltage_max_mv: 880,
            power_meter_available: true, power_meter_source: 'Smart Life'
          },
          progress: {
            current_step: 2, total_steps: 10,
            current_freq_mhz: 821, current_voltage_mv: 841,
            elapsed_secs: 102, remaining_secs: 480,
            step_elapsed_secs: 42, step_duration_secs: 60,
            step_phase: 'measuring',
            live_hashrate_ksol: 254.2, live_power_w: 1524,
            live_efficiency_j_per_ksol: 6.0, live_max_temp_c: 72.0,
            live_accepted_shares: 12, live_rejected_shares: 0,
            live_valid_solutions: 148, live_hw_errors: 42,
            live_boards: boardsSample
          },
          best_performance: stepsSample[1],
          best_efficiency: stepsSample[1],
          steps: stepsSample
        };
        let reportsList = [
          {
            id: 'scan-pre-ntp-1',
            created_at_unix: 12345,
            config: { freq_min_mhz: 820, freq_max_mhz: 821 },
            best: stepsSample[1],
            state: 'completed'
          }
        ];
        let savedOperatingPayloads = [];
        let savedStabPayloads = [];
        let deletedId = null;

        globalThis.fetch = async (url, opts) => {
          const href = String(url);
          if (href === '/api/v1/scanner/status') {
            return { ok: true, status: 200, json: async () => runningStatus };
          }
          if (href === '/api/v1/scanner/reports') {
            return { ok: true, status: 200, json: async () => ({ reports: reportsList }) };
          }
          if (href === '/api/v1/scanner/reports/scan-pre-ntp-1' && opts?.method === 'DELETE') {
            deletedId = 'scan-pre-ntp-1';
            reportsList = [];
            return { ok: true, status: 200, json: async () => ({ deleted: true, id: 'scan-pre-ntp-1' }) };
          }
          if (href === '/api/v1/scanner/reports/scan-pre-ntp-1') {
            return {
              ok: true, status: 200,
              json: async () => ({
                id: 'scan-pre-ntp-1', created_at_unix: 12345, family: 'z15',
                best_performance: stepsSample[1], best_efficiency: stepsSample[1],
                steps: stepsSample
              })
            };
          }
          if (href === '/api/v1/operating/settings' && opts?.method === 'POST') {
            const parsed = JSON.parse(opts.body);
            savedOperatingPayloads.push(parsed);
            return { ok: true, status: 200, json: async () => ({ revision: parsed.expected_revision + 1, settings: parsed.settings }) };
          }
          if (href === '/api/v1/operating/settings') {
            return {
              ok: true, status: 200,
              json: async () => ({
                revision: 5,
                voltage_available: false,
                settings: {
                  templates: [{ name: 'Default', frequency_mhz: 700, board_mhz: [null, null, null], chip_mhz: [[null, null, null], [null, null, null], [null, null, null]] }],
                  frequency_presets: [],
                  selected: 'Default'
                }
              })
            };
          }
          if (href === '/api/v1/stabilization' && opts?.method === 'POST') {
            const parsed = JSON.parse(opts.body);
            savedStabPayloads.push(parsed);
            return { ok: true, status: 200, json: async () => ({ available: true, stabilization_presets: [parsed.preset] }) };
          }
          if (href === '/api/v1/stabilization') {
            return { ok: true, status: 200, json: async () => ({ available: true, stabilization_presets: [] }) };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        };

        await loadScannerStatus(false);
        await loadScannerReports();

        // 1. Live current-step debug panel
        eq(get('scanner-live-step-panel').hidden, false, 'live step panel visible while running');
        eq(get('scanner-live-freq-badge').textContent, '821 MHz · 841 mV', 'live freq badge');
        eq(get('scanner-live-phase-badge').textContent, t('scannerPhaseMeasuring'), 'live phase badge');
        eq(get('scanner-live-step-timer').textContent, '00:42 / 01:00', 'live step timer');
        eq(get('scanner-step-progress-fill').style.width, '70%', 'step progress fill width');
        eq(get('scanner-live-kpi-hashrate').textContent, '254.2 kSol/s', 'live KPI hashrate');
        eq(collectText(get('scanner-live-kpi-power')).includes('1524'), true, 'live KPI power main line');
        eq(collectText(get('scanner-live-kpi-power')).includes('6'), true, 'live KPI power efficiency sub line');
        eq(get('scanner-live-kpi-temp').textContent, '72 °C', 'live KPI temp');
        eq(get('scanner-live-kpi-shares').textContent, '12 / 0', 'live KPI shares');
        eq(get('scanner-live-kpi-solutions').textContent, '148 / 42', 'live KPI solutions/HW');
        eq(get('scanner-live-boards').children.length, 2, '2 live board mini-cards rendered');
        eq(collectText(get('scanner-live-boards')).includes('Ч1:'), true, 'russian chip short label rendered');

        // 2. Sweep SVG chart rendered & tab switchable
        eq(get('scanner-live-chart-wrap').hidden, false, 'live sweep chart shown with 2 steps');
        eq(get('scanner-live-chart').children.length > 5, true, 'svg chart primitives created');
        get('scanner-live-chart-tabs').children[2].click();
        eq(get('scanner-live-chart-tabs').children[2].classList.contains('active'), true, 'power tab active after click');

        // 3. Expandable step rows + checkbox + Solutions column + expansion preserved across re-render
        const liveTbody = get('scanner-live-steps');
        eq(liveTbody.children.length, 2, '2 step rows initially');
        eq(liveTbody.children[0].children.length, 11, '11 columns including checkbox and Solutions');
        eq(liveTbody.children[0].children[8].textContent, '140', 'valid_solutions column value');
        const expandBtn = liveTbody.children[0].children[1].children[0];
        eq(expandBtn.textContent, '▸', 'collapsed arrow initially');
        expandBtn.click();
        eq(liveTbody.children.length, 3, 'expanded detail row inserted');
        eq(liveTbody.children[1].className, 'scanner-step-detail-row', 'detail row class');
        // Check first row checkbox and ensure preserved across 2s poll re-render
        const rowCheck = get('scanner-live-steps').children[0].children[0].children[0];
        rowCheck.checked = true;
        rowCheck.dispatch('change');
        eq(get('scanner-live-bulk-bar').hidden, false, 'live bulk bar visible when step checked');
        // Re-render status (simulating 2s live poll) must keep row expanded & checkbox checked
        renderScannerStatus();
        eq(get('scanner-live-steps').children.length, 3, 'expanded row preserved across live poll');
        eq(get('scanner-live-steps').children[0].children[0].children[0].checked, true, 'checked step preserved across live poll');
        // Verify interactive per-chip best card is rendered live and preserves manual selection across polls
        eq(get('scanner-live-chip-best').hidden, false, 'live per-chip best card visible');
        const liveSelects = findAll(get('scanner-live-chip-best'), el => el.className && el.className.includes('scanner-chip-select'));
        eq(liveSelects.length, 4, '4 per-chip selects rendered across 2 boards');
        liveSelects[0].value = '820';
        liveSelects[0].dispatch('change');
        renderScannerStatus();
        const liveSelectsAfter = findAll(get('scanner-live-chip-best'), el => el.className && el.className.includes('scanner-chip-select'));
        eq(liveSelectsAfter[0].value, '820', 'manual per-chip selection preserved across poll');

        // 4. 1 mV voltage step allowed in readScannerConfigPayload
        get('scanner-freq-min').value = '820';
        get('scanner-freq-max').value = '825';
        get('scanner-freq-step').value = '1';
        get('scanner-step-duration').value = '60';
        get('scanner-max-temp').value = '80';
        get('scanner-fan-auto').checked = true;
        get('scanner-volt-min').value = '840';
        get('scanner-volt-max').value = '842';
        get('scanner-volt-step').value = '1';
        const cfgPayload = readScannerConfigPayload();
        eq(cfgPayload !== null && cfgPayload.voltage_step_mv === 1, true, '1 mV voltage step accepted');

        // 5. Pre-NTP timestamp & saved report inspect + delete closes detail card
        const repRow = get('scanner-reports-list').children[0];
        eq(repRow.children[0].textContent, t('scannerPreNtpTime'), 'pre-NTP report shows localized label');
        await openScannerReport('scan-pre-ntp-1');
        eq(get('scanner-report-detail-card').hidden, false, 'report detail opened');
        eq(get('scanner-detail-chart-wrap').hidden, false, 'detail sweep chart visible');
        eq(get('scanner-detail-chip-best').hidden, false, 'detail per-chip best card visible');

        // 6. Save as Profile & Save as Frequency Preset from detail per-chip card
        const detailCard = get('scanner-detail-chip-best');
        const detailSelects = findAll(detailCard, el => el.className && el.className.includes('scanner-chip-select'));
        eq(detailSelects.length, 4, '4 per-chip selects rendered in detail card');
        eq(detailSelects[0].value, '821', 'auto-best pre-selected to 821');
        detailSelects[0].value = '820';
        detailSelects[0].dispatch('change');
        const nameInput = findAll(detailCard, el => el.className === 'scanner-chip-best-name-input')[0];
        eq(Boolean(nameInput), true, 'profile/preset name input rendered in detail footer');
        nameInput.value = 'Custom Scan';
        nameInput.dispatch('input');
        const footerWrap = findAll(detailCard, el => el.className === 'scanner-chip-best-footer-actions')[0];
        const footerBtns = footerWrap.children;
        eq(footerBtns.length, 2, 'save profile and save freq preset buttons rendered');
        footerBtns[0].click();
        for (let i = 0; i < 16; i++) await Promise.resolve();
        eq(savedOperatingPayloads.length, 1, 'profile POST sent');
        eq(savedOperatingPayloads[0].settings.selected, 'Custom Scan', 'saved profile selected');
        eq(savedOperatingPayloads[0].settings.templates.some(tpl => tpl.name === 'Custom Scan' && Array.isArray(tpl.chip_mhz) && tpl.chip_mhz[0][0] === 820), true, 'manual chip_mhz override saved in profile');

        const footerBtns2 = findAll(get('scanner-detail-chip-best'), el => el.className === 'scanner-chip-best-footer-actions')[0].children;
        footerBtns2[1].click();
        for (let i = 0; i < 16; i++) await Promise.resolve();
        eq(savedOperatingPayloads.length, 2, 'freq preset POST sent');
        eq(savedOperatingPayloads[1].settings.frequency_presets.some(fp => fp.name === 'Custom Scan' && fp.chip_mhz[0][0] === 820), true, 'freq preset saved');

        // 7. Bulk step selection -> Save as Stabilization Ladder
        const detailRows = get('scanner-report-detail-steps').children;
        detailRows[0].children[0].children[0].checked = true;
        detailRows[0].children[0].children[0].dispatch('change');
        detailRows[1].children[0].children[0].checked = true;
        detailRows[1].children[0].children[0].dispatch('change');
        const detailBulkBtns = findAll(get('scanner-detail-bulk-bar'), el => el.className === 'scanner-bulk-actions')[0].children;
        eq(detailBulkBtns.length, 3, 'bulk bar shows 3 actions');
        detailBulkBtns[1].click();
        for (let i = 0; i < 16; i++) await Promise.resolve();
        eq(savedStabPayloads.length, 1, 'stabilization save_preset POST sent');
        eq(savedStabPayloads[0].action, 'save_preset', 'stabilization action is save_preset');
        eq(JSON.stringify(savedStabPayloads[0].preset.config.safe_frequencies_mhz), JSON.stringify([821, 820]), 'ladder sorted descending');

        // Click Delete -> inline Confirm -> triggers DELETE and closes detail card
        const actionsWrap = repRow.children[4].children[0];
        actionsWrap.children[1].click();
        const confirmBtn = get('scanner-reports-list').children[0].children[4].children[0].children[1];
        eq(confirmBtn.textContent, t('scannerReportDeleteConfirm'), 'inline confirm shown');
        confirmBtn.click();
        for (let i = 0; i < 12; i++) await Promise.resolve();
        eq(deletedId, 'scan-pre-ntp-1', 'DELETE endpoint called for report');
        eq(get('scanner-report-detail-card').hidden, true, 'active report detail closed on delete');
        eq(get('scanner-reports-list').children.length, 0, 'deleted report removed from list');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks_for_locale(ru_checks, "ru");
}

#[test]
fn header_device_model_title_and_scanner_auto_resume_ui_work() {
    let checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      async function contract() {
        document.title = 'UNAos — miner management';
        const postedScans = [];
        globalThis.fetch = async (url, opts) => {
          const href = url && typeof url === 'object' && url.href ? String(url.href) : String(url);
          if (href.startsWith('/api/v1/auth/status')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                authenticated: true,
                username: 'admin',
                role: 'admin',
                initial_password: false,
                device_model: 'Antminer Z15e'
              })
            };
          }
          if (href === '/api/v1/scanner/status') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                state: 'completed',
                capabilities: {
                  family: 'z15',
                  freq_min_mhz: 450,
                  freq_max_mhz: 900,
                  default_step_mhz: 25,
                  voltage_supported: false,
                  board_count: 3
                },
                config: {
                  freq_min_mhz: 600,
                  freq_max_mhz: 700,
                  freq_step_mhz: 25,
                  step_duration_secs: 30,
                  max_temp_c: 80,
                  boards: [true, true, true],
                  auto_resume: false
                },
                progress: { current_step: 5, total_steps: 5, elapsed_secs: 150, remaining_secs: 0 },
                steps: [],
                resumed_profile: 'Eco 650',
                resume_error: null
              })
            };
          }
          if (href === '/api/v1/scanner/start' && opts?.method === 'POST') {
            postedScans.push(JSON.parse(opts.body));
            return {
              ok: true,
              status: 200,
              json: async () => ({
                state: 'running',
                capabilities: { family: 'z15', freq_min_mhz: 450, freq_max_mhz: 900, default_step_mhz: 25, voltage_supported: false, board_count: 3 },
                config: JSON.parse(opts.body),
                progress: { current_step: 0, total_steps: 5, elapsed_secs: 0, remaining_secs: 150 },
                steps: []
              })
            };
          }
          if (href === '/api/v1/scanner/reports/scan-auto-1') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                id: 'scan-auto-1',
                created_at_unix: 1798673400,
                family: 'z15',
                state: 'completed',
                steps: [],
                resumed_profile: null,
                resume_error: 'Profile missing'
              })
            };
          }
          if (href.includes('/api/v1/overview/summary')) {
            return { ok: true, status: 200, json: async () => fixture };
          }
          return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
        };

        // 1. Header identity populates immediately on authStatus before summary loads
        harnessMain.dataset.view = 'scanner';
        await loadAuthStatus(false);
        eq(get('device-placeholder').hidden, true, 'placeholder hidden after authStatus');
        eq(get('header-device').hidden, false, 'header-device visible after authStatus');
        eq(get('device-model').textContent, 'Antminer Z15e', 'exact model from authStatus');
        eq(document.title, 'Antminer Z15e · UNA OS', 'document.title updated from authStatus');
        eq(get('una-hero-device-model').hidden, false, 'hero device badge visible');
        eq(get('una-hero-device-model').textContent, 'Antminer Z15e', 'hero device badge text');
        eq(get('header-os-version').textContent, 'UNA OS', 'header OS version default before version arrives');

        // 2. Generic "family" summary metric must not override exact authStatus device_model
        fixture = {
          widgets: [{
            id: 'system',
            title: 'System',
            source: { kind: 'solution', id: 'sys', name: 'System' },
            metrics: [
              { id: 'device-model', label: 'Model', value: 'Antminer Z15 family' },
              { id: 'firmware-version', label: 'Version', value: '2.1.1-rc.1' }
            ]
          }]
        };
        await load('summary');
        eq(resolvedDeviceModel(), 'Antminer Z15e', 'authStatus exact model beats family metric');
        eq(get('device-model').textContent, 'Antminer Z15e', 'header keeps exact model');
        eq(get('header-os-version').textContent, 'UNA OS 2.1.1-rc.1', 'header dropdown shows OS version');
        eq(document.title, 'Antminer Z15e · UNA OS', 'title stays exact');

        // 3. Exact summary metric overrides authStatus if authStatus were generic
        authStatus.device_model = 'Antminer Z15 family';
        fixture = {
          widgets: [{
            id: 'system',
            title: 'System',
            source: { kind: 'solution', id: 'sys', name: 'System' },
            metrics: [
              { id: 'device-model', label: 'Model', value: 'Antminer Z15j' },
              { id: 'firmware-version', label: 'Version', value: '2.1.1-rc.1' }
            ]
          }]
        };
        await load('summary');
        eq(resolvedDeviceModel(), 'Antminer Z15j', 'exact metric beats generic authStatus');
        eq(document.title, 'Antminer Z15j · UNA OS', 'title updates to exact metric');

        // 4. Scanner auto_resume seeding, POST payload, and live/report status pills
        await loadScannerStatus(false);
        eq(get('scanner-auto-resume').checked, false, 'seedScannerConfig respects auto_resume: false');
        eq(get('scanner-resume-status').hidden, false, 'live resume status visible');
        eq(get('scanner-resumed-pill').hidden, false, 'live resumed pill visible');
        eq(get('scanner-resumed-pill').textContent, t('scannerResumedProfile', { profile: 'Eco 650' }), 'live resumed pill text');
        eq(get('scanner-resume-error').hidden, true, 'live resume error hidden');

        await startScanner({ preventDefault() {} });
        eq(postedScans.length, 1, 'first start POST sent');
        eq(postedScans[0].auto_resume, false, 'POST carries auto_resume: false');

        get('scanner-auto-resume').checked = true;
        await startScanner({ preventDefault() {} });
        eq(postedScans.length, 2, 'second start POST sent');
        eq(postedScans[1].auto_resume, true, 'POST carries auto_resume: true');

        await openScannerReport('scan-auto-1');
        eq(get('scanner-report-resume-status').hidden, false, 'report resume status visible');
        eq(get('scanner-report-resumed-pill').hidden, true, 'report resumed pill hidden');
        eq(get('scanner-report-resume-error').hidden, false, 'report resume error visible');
        eq(get('scanner-report-resume-error').textContent, t('scannerResumeFailed', { error: 'Profile missing' }), 'report resume error text');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks(checks);
}

#[test]
fn scanner_steps_multi_column_filters_and_sorting_work() {
    let checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      function collectText(node) {
        if (!node) return '';
        let out = String(node.textContent || '');
        for (const ch of node.children || []) out += ' ' + collectText(ch);
        return out;
      }
      function rowFreqs(tbodyId) {
        return get(tbodyId).children
          .filter(r => r.className !== 'scanner-step-detail-row')
          .map(r => collectText(r.children[1]).trim());
      }
      async function contract() {
        const stepsWithPower = [
          {
            index: 0, freq_mhz: 780, voltage_mv: 820, avg_hashrate_ksol: 230.0,
            power_w: 1400, efficiency_j_per_ksol: 6.09, max_temp_c: 68.0,
            accepted_shares: 10, rejected_shares: 0, valid_solutions: 120, hw_errors: 0, status: 'ok',
            boards: [{ board: 0, avg_hashrate_ksol: 230.0, max_temp_c: 68.0, hw_errors: 0, chips: [{ chip: 0, freq_mhz: 780, temp_c: 68.0, hw_errors: 0 }] }]
          },
          {
            index: 1, freq_mhz: 800, voltage_mv: 830, avg_hashrate_ksol: 245.5,
            power_w: 1520, efficiency_j_per_ksol: 6.19, max_temp_c: 74.0,
            accepted_shares: 15, rejected_shares: 0, valid_solutions: 150, hw_errors: 2, status: 'ok'
          },
          {
            index: 2, freq_mhz: 820, voltage_mv: 840, avg_hashrate_ksol: 260.2,
            power_w: 1680, efficiency_j_per_ksol: 6.46, max_temp_c: 86.0,
            accepted_shares: 8, rejected_shares: 1, valid_solutions: 95, hw_errors: 18, status: 'thermal_limit'
          },
          {
            index: 3, freq_mhz: 840, voltage_mv: 850, avg_hashrate_ksol: 255.0,
            power_w: null, efficiency_j_per_ksol: null, max_temp_c: 76.0,
            accepted_shares: 12, rejected_shares: 0, valid_solutions: null, hw_errors: 1, status: 'ok'
          }
        ];
        const reportNoPower = {
          id: 'scan-no-power',
          created_at_unix: 1700000100,
          state: 'completed',
          family: 'z15',
          steps: [
            { index: 0, freq_mhz: 700, voltage_mv: 800, avg_hashrate_ksol: 210.0, max_temp_c: 65.0, accepted_shares: 5, rejected_shares: 0, valid_solutions: 50, hw_errors: 0, status: 'ok' },
            { index: 1, freq_mhz: 750, voltage_mv: 810, avg_hashrate_ksol: 225.0, max_temp_c: 79.0, accepted_shares: 9, rejected_shares: 0, valid_solutions: 80, hw_errors: 4, status: 'unstable' }
          ]
        };
        globalThis.fetch = async (url) => {
          const href = url && typeof url === 'object' && url.href ? String(url.href) : String(url);
          if (href === '/api/v1/scanner/status') {
            return {
              ok: true, status: 200,
              json: async () => ({
                state: 'running',
                power_meter_available: true,
                capabilities: { family: 'z15', freq_min_mhz: 700, freq_max_mhz: 900, freq_step_mhz: 5, voltage_min_mv: 800, voltage_max_mv: 900, voltage_step_mv: 5 },
                steps: stepsWithPower
              })
            };
          }
          if (href === '/api/v1/scanner/reports/scan-no-power') {
            return { ok: true, status: 200, json: async () => reportNoPower };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        };

        await loadScannerStatus(false);

        // Filter bar mounted and visible with power/efficiency fields shown
        eq(get('scanner-live-filter-bar').hidden, false, 'live filter bar visible');
        eq(get('scanner-live-filter-power-wrap').hidden, false, 'power filter visible when data present');
        eq(get('scanner-live-filter-eff-wrap').hidden, false, 'efficiency filter visible when data present');
        eq(get('scanner-live-filter-count').textContent, 'Showing 4 of 4', 'initial count pill');
        eq(get('scanner-live-filter-active').hidden, true, 'active badge hidden initially');
        eq(get('scanner-live-filter-reset-btn').disabled, true, 'reset disabled initially');

        // Keep reference to input DOM node to confirm no replacement across live poll re-renders
        const hrInputRef = get('scanner-live-filter-min-hashrate');
        const tempInputRef = get('scanner-live-filter-max-temp');
        const hwInputRef = get('scanner-live-filter-max-hw');
        const statusSelRef = get('scanner-live-filter-status');

        // 1. Multi-column simultaneous AND filtering: minHashrate>=240, maxTemp<=78, maxHw<=2, status=ok
        hrInputRef.value = '240';
        hrInputRef.dispatch('input');
        tempInputRef.value = '78';
        tempInputRef.dispatch('input');
        hwInputRef.value = '2';
        hwInputRef.dispatch('input');
        statusSelRef.value = 'ok';
        statusSelRef.dispatch('change');

        eq(get('scanner-live-filter-count').textContent, 'Showing 2 of 4', 'multi-column AND count');
        eq(get('scanner-live-filter-active').hidden, false, 'active badge visible');
        eq(get('scanner-live-filter-active').textContent, '4 active', 'active badge count');
        eq(get('scanner-live-filter-reset-btn').disabled, false, 'reset enabled when filters active');
        eq(rowFreqs('scanner-live-steps').map(s => s.includes('800') || s.includes('840')).every(Boolean), true, 'only 800 and 840 MHz match');
        eq(get('scanner-live-steps').children.length, 2, '2 rows match AND filters');

        // Simulate live 3s poll re-render: DOM input nodes MUST be identical instances
        renderScannerStatus();
        eq(get('scanner-live-filter-min-hashrate') === hrInputRef, true, 'minHashrate input node preserved across poll');
        eq(get('scanner-live-filter-max-temp') === tempInputRef, true, 'maxTemp input node preserved across poll');
        eq(get('scanner-live-filter-status') === statusSelRef, true, 'status select node preserved across poll');
        eq(get('scanner-live-steps').children.length, 2, 'filtered row count preserved across poll');

        // 2. Select filtered -> adds matching keys to bulk selection and enables bulk bar
        get('scanner-live-filter-select-btn').click();
        eq(get('scanner-live-bulk-bar').hidden, false, 'bulk bar visible after Select filtered');
        eq(get('scanner-live-select-all').checked, true, 'select-all checked for visible filtered rows');
        eq(scannerScopeState.live.selectedStepKeys.size, 2, '2 filtered keys selected');
        eq(scannerScopeState.live.selectedStepKeys.has('1'), true, 'step index 1 selected');
        eq(scannerScopeState.live.selectedStepKeys.has('3'), true, 'step index 3 selected');

        // Unchecking select-all clears only visible rows (first add index 0 while hidden)
        scannerScopeState.live.selectedStepKeys.add('0');
        get('scanner-live-select-all').checked = false;
        get('scanner-live-select-all').dispatch('change');
        eq(scannerScopeState.live.selectedStepKeys.has('0'), true, 'hidden selected row preserved when unchecking select-all');
        eq(scannerScopeState.live.selectedStepKeys.has('1'), false, 'visible row 1 unchecked');
        eq(scannerScopeState.live.selectedStepKeys.has('3'), false, 'visible row 3 unchecked');

        // Empty filter match shows localized message
        hrInputRef.value = '999';
        hrInputRef.dispatch('input');
        eq(get('scanner-live-steps').children.length, 1, 'empty filter row rendered');
        eq(get('scanner-live-steps').children[0].children[0].textContent, t('scannerFilterNoMatches'), 'empty filter message');
        eq(get('scanner-live-filter-select-btn').disabled, true, 'select filtered disabled when no matches');

        // 3. Reset filters restores all rows and clears inputs
        get('scanner-live-filter-reset-btn').click();
        eq(hrInputRef.value, '', 'minHashrate cleared');
        eq(tempInputRef.value, '', 'maxTemp cleared');
        eq(hwInputRef.value, '', 'maxHw cleared');
        eq(statusSelRef.value, 'all', 'status reset to all');
        eq(get('scanner-live-steps').children.length, 4, 'all 4 rows restored');
        eq(get('scanner-live-filter-count').textContent, 'Showing 4 of 4', 'count restored');

        // Status 'selected' shows only previously preserved key '0'
        statusSelRef.value = 'selected';
        statusSelRef.dispatch('change');
        eq(get('scanner-live-steps').children.length, 1, 'selected-only shows 1 row');
        eq(rowFreqs('scanner-live-steps')[0].includes('780'), true, 'selected-only shows 780 MHz');
        get('scanner-live-filter-reset-btn').click();

        // 4. Column sorting: hashrate desc -> asc -> clear
        get('scanner-live-sort-btn-hashrate').click();
        eq(get('scanner-live-sort-th-hashrate').getAttribute('aria-sort'), 'descending', 'hashrate first click desc');
        eq(get('scanner-live-sort-ind-hashrate').textContent, '▼', 'desc indicator');
        eq(rowFreqs('scanner-live-steps')[0].includes('820'), true, 'highest hashrate first (820)');
        eq(rowFreqs('scanner-live-steps')[3].includes('780'), true, 'lowest hashrate last (780)');

        get('scanner-live-sort-btn-hashrate').click();
        eq(get('scanner-live-sort-th-hashrate').getAttribute('aria-sort'), 'ascending', 'hashrate second click asc');
        eq(get('scanner-live-sort-ind-hashrate').textContent, '▲', 'asc indicator');
        eq(rowFreqs('scanner-live-steps')[0].includes('780'), true, 'lowest hashrate first (780)');

        get('scanner-live-sort-btn-hashrate').click();
        eq(get('scanner-live-sort-th-hashrate').getAttribute('aria-sort'), 'none', 'hashrate third click clears sort');
        eq(get('scanner-live-sort-ind-hashrate').textContent, '⇅', 'inactive indicator');

        // hw asc -> desc -> clear
        get('scanner-live-sort-btn-hw').click();
        eq(get('scanner-live-sort-th-hw').getAttribute('aria-sort'), 'ascending', 'hw first click asc');
        eq(rowFreqs('scanner-live-steps')[0].includes('780'), true, 'lowest hw first (780: 0)');
        eq(rowFreqs('scanner-live-steps')[3].includes('820'), true, 'highest hw last (820: 18)');

        // Missing/null values always sort to bottom regardless of asc/desc (power on step 3 is null)
        get('scanner-live-sort-btn-power').click();
        eq(rowFreqs('scanner-live-steps')[3].includes('840'), true, 'null power at bottom in asc');
        get('scanner-live-sort-btn-power').click();
        eq(rowFreqs('scanner-live-steps')[3].includes('840'), true, 'null power at bottom in desc');

        // 5. Detail report without power/efficiency hides power/eff filter fields and resets state on open
        await openScannerReport('scan-no-power');
        eq(get('scanner-detail-filter-bar').hidden, false, 'detail filter bar visible');
        eq(get('scanner-detail-filter-power-wrap').hidden, true, 'power filter hidden when no power data');
        eq(get('scanner-detail-filter-eff-wrap').hidden, true, 'efficiency filter hidden when no efficiency data');
        get('scanner-detail-filter-status').value = 'issues';
        get('scanner-detail-filter-status').dispatch('change');
        eq(get('scanner-report-detail-steps').children.length, 1, 'detail issues filter shows 1 row');
        eq(rowFreqs('scanner-report-detail-steps')[0].includes('750'), true, 'unstable step shown');

        // Re-opening resets detail filter inputs and sort state
        await openScannerReport('scan-no-power');
        eq(get('scanner-detail-filter-status').value, 'all', 'detail status reset on reopen');
        eq(get('scanner-report-detail-steps').children.length, 2, 'all detail rows restored on reopen');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks(checks);
}

#[test]
fn devfee_card_support_waiver_and_asia_pool_region_work() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let html = std::fs::read_to_string(root.join("ui/web/index.html")).unwrap();
    assert!(html.contains(r#"id="una-devfee-card""#));
    assert!(html.contains(r#"data-unaos-bps="0""#));
    assert!(html.contains(r#"data-unaos-bps="50""#));
    assert!(html.contains(r#"data-unaos-bps="100""#));
    assert!(html.contains(r#"data-unaos-bps="200""#));
    assert!(html.contains(r#"<option value="asia">ASIA (asia-pool.unahash.com:3333)</option>"#));
    assert!(
        html.contains(r#"<option value="asia">ASIA (wss://asia-pool.unahash.com:443)</option>"#)
    );
    assert!(!html.contains(r##"href="#alert""##));

    let checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      function ok(cond, where) { if (!cond) throw new Error(where); }
      async function contract() {
        // Seed static HTML controls inside the Boa fake DOM before binding services
        const seededSupport = ['0', '50', '100', '200'].map(bps => {
          const btn = new Element();
          btn.dataset.unaosBps = bps;
          btn.textContent = (Number(bps) / 100) + '%';
          return btn;
        });
        get('devfee-support-group').replaceChildren(...seededSupport);
        for (const id of ['una-pool-region', 'una-proxy-region']) {
          get(id).replaceChildren(...['ru', 'eu', 'us', 'asia'].map(v => {
            const o = new Element();
            o.value = v;
            return o;
          }));
        }
        bindServices();

        const requests = [];
        let state = {
          device_id: 'a3f9c210e4b719d2',
          effective_fee_bps: 50,
          base_fee_bps: 100,
          una_pool_discount: true,
          unaos_support_bps: 0,
          waiver: {
            active: false,
            valid: false,
            expired: false,
            tier: null,
            fee_bps: null,
            expires_unix: null,
            note: null,
            error: null
          },
          route: {
            active_region: 'ru',
            active_host: 'ru-pool.unahash.com',
            latency_ms: 28.4,
            connected: true,
            throttled: true,
            regions: [
              { region: 'ru', host: 'ru-pool.unahash.com', reachable: true, latency_ms: 28.4 },
              { region: 'eu', host: 'eu-pool.unahash.com', reachable: true, latency_ms: 54.1 },
              { region: 'us', host: 'us-pool.unahash.com', reachable: true, latency_ms: 142.0 },
              { region: 'asia', host: 'asia-pool.unahash.com', reachable: false, latency_ms: null }
            ]
          },
          stats: {
            devfee_shares_accepted: 12,
            unaos_shares_accepted: 0
          }
        };

        authState = 'authenticated';
        authStatus = { username: 'admin', role: 'admin' };

        globalThis.fetch = async (url, init) => {
          const href = url && typeof url === 'object' && url.href ? String(url.href) : String(url);
          const method = (init && init.method) || 'GET';
          const body = init && init.body ? JSON.parse(String(init.body)) : null;
          requests.push({ href, method, body });

          if (href === '/api/v1/devfee' && method === 'GET') {
            return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(state)) };
          }
          if (href === '/api/v1/devfee?probe=1' && method === 'GET') {
            state.route.regions[0].latency_ms = 21.0;
            return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(state)) };
          }
          if (href === '/api/v1/devfee' && method === 'POST') {
            if (body && body.unaos_support_bps !== undefined) {
              state.unaos_support_bps = body.unaos_support_bps;
              return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(state)) };
            }
            if (body && body.waiver_token === 'BAD-TOKEN') {
              return {
                ok: false,
                status: 400,
                json: async () => ({ error: 'invalid_waiver', detail: 'Waiver signature invalid for this device.' })
              };
            }
            if (body && body.waiver_token === 'UNA-FREE-TESTER') {
              state.effective_fee_bps = 0;
              state.waiver = {
                active: true,
                valid: true,
                expired: false,
                tier: 'Tester Waiver',
                fee_bps: 0,
                expires_unix: null,
                note: 'Early hardware tester',
                error: null
              };
              return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(state)) };
            }
            if (body && body.waiver_token === '') {
              state.effective_fee_bps = 100;
              state.una_pool_discount = false;
              state.waiver = { active: false, valid: false, expired: false, tier: null, fee_bps: null, expires_unix: null, note: null, error: null };
              return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(state)) };
            }
          }
          return { ok: true, status: 200, json: async () => ({}) };
        };

        await loadDevfee(false);

        eq(get('una-devfee-card').hidden, false, 'devfee card visible');
        eq(get('devfee-device-id').textContent, 'a3f9c210e4b719d2', 'device id rendered');
        eq(get('devfee-throttle-banner').hidden, false, 'throttle banner shown when route.throttled=true');

        // 0.5% discount badge names UNA Pool (Solo), NOT UNA Proxy
        ok(get('devfee-rate-badge').textContent.includes('0.5%'), 'discount badge shows 0.5%');
        ok(get('devfee-rate-badge').textContent.includes('UNA Pool (Solo)'), 'discount badge names UNA Pool (Solo)');
        ok(!get('devfee-rate-badge').textContent.includes('Proxy'), 'discount badge does not mention Proxy');

        // 4 regional pills rendered (ru, eu, us, asia)
        const regionPills = get('devfee-regions-strip').children;
        eq(regionPills.length, 4, '4 regional pills rendered');
        eq(regionPills.map(p => p.dataset.region).join(','), 'ru,eu,us,asia', 'region order');
        ok(regionPills[0].className.includes('is-active'), 'ru marked active');
        ok(regionPills[3].className.includes('latency-offline'), 'asia marked offline');

        // Default 0% UNA OS support selected
        const supportButtons = get('devfee-support-group').children;
        eq(supportButtons.length, 4, '4 support buttons');
        eq(supportButtons[0].getAttribute('aria-pressed'), 'true', '0% selected by default');
        eq(supportButtons[2].getAttribute('aria-pressed'), 'false', '1% unselected initially');

        const flush = async () => {
          for (let i = 0; i < 12; i++) await Promise.resolve();
        };

        // Probe button calls GET /api/v1/devfee?probe=1
        get('devfee-probe-btn').click();
        await flush();
        ok(requests.some(r => r.href === '/api/v1/devfee?probe=1' && r.method === 'GET'), 'probe query preserved');

        // Switching UNA OS support pill 0% -> 1% sends POST /api/v1/devfee
        supportButtons[2].click();
        await flush();
        const supportPost = requests.find(r => r.href === '/api/v1/devfee' && r.method === 'POST' && r.body && r.body.unaos_support_bps === 100);
        ok(Boolean(supportPost), 'POST unaos_support_bps=100 sent');
        eq(supportButtons[2].getAttribute('aria-pressed'), 'true', '1% selected after POST');
        eq(supportButtons[0].getAttribute('aria-pressed'), 'false', '0% unselected after POST');

        // Invalid waiver shows 400 detail error and preserves input DOM node
        const inputRef = get('devfee-waiver-input');
        inputRef.value = 'BAD-TOKEN';
        get('devfee-waiver-form').dispatch('submit', { preventDefault() {} });
        await flush();
        eq(get('devfee-waiver-input') === inputRef, true, 'waiver input DOM node preserved');
        eq(get('devfee-waiver-message').textContent, 'Waiver signature invalid for this device.', '400 detail shown');

        // Valid waiver sends POST and renders active 0% tester waiver badge + Remove button
        inputRef.value = 'UNA-FREE-TESTER';
        get('devfee-waiver-form').dispatch('submit', { preventDefault() {} });
        await flush();
        ok(requests.some(r => r.href === '/api/v1/devfee' && r.method === 'POST' && r.body && r.body.waiver_token === 'UNA-FREE-TESTER'), 'POST waiver_token sent');
        ok(get('devfee-rate-badge').textContent.includes('0%') && get('devfee-rate-badge').textContent.includes('Tester Waiver'), '0% tester waiver badge active');
        eq(get('devfee-waiver-form-wrap').hidden, true, 'waiver input form hidden while active');
        eq(get('devfee-waiver-active-box').hidden, false, 'waiver active summary visible');

        // Remove waiver button sends empty waiver_token
        get('devfee-waiver-remove-btn').click();
        await flush();
        ok(requests.some(r => r.href === '/api/v1/devfee' && r.method === 'POST' && r.body && r.body.waiver_token === ''), 'POST waiver_token="" sent');
        eq(get('devfee-waiver-active-box').hidden, true, 'waiver summary hidden after removal');
        eq(get('devfee-waiver-form-wrap').hidden, false, 'waiver form visible after removal');

        // ASIA region available in UNA Pool & UNA Proxy helpers
        eq(UNA_REGION_ENDPOINTS.asia[0], 'stratum+tcp://asia-pool.unahash.com:3333', 'UNA Pool asia primary endpoint');
        eq(unaProxyRegionEndpoints('asia', 'kryptex')[0], 'wss://asia-pool.unahash.com:443/zec/proxy/kryptex', 'UNA Proxy asia primary endpoint');
        ok(UNA_REGION_ORDER.ru.includes('asia'), 'asia included in fallback order');
        eq(get('una-pool-region').children.some(o => o.value === 'asia'), true, 'una-pool-region includes asia');
        eq(get('una-proxy-region').children.some(o => o.value === 'asia'), true, 'una-proxy-region includes asia');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks(checks);
}

#[test]
fn update_available_popup_dismiss_persists_per_version_and_hides_on_updates_tab() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let html = std::fs::read_to_string(root.join("ui/web/index.html")).unwrap();
    assert!(html.contains(r#"id="update-available-popup""#));
    assert!(html.contains(r#"id="update-popup-goto""#));
    assert!(html.contains(r#"id="update-popup-dismiss""#));
    assert!(html.contains(r#"id="update-popup-close""#));
    assert!(html.contains(r#"id="os-last-checked""#));

    let checks = r#"
      globalThis.result = 'pending';
      function eq(a, b, where) { if (a !== b) throw new Error(where + ': ' + a + ' !== ' + b); }
      function ok(cond, where) { if (!cond) throw new Error(where); }
      async function contract() {
        localStorage.clear();
        bindUpdatePopup();
        main.dataset.view = 'summary';
        location.pathname = '/overview/summary';
        location.search = '';
        location.href = 'http://local/overview/summary';

        const makeSnap = (overrides = {}) => Object.assign({
          installed: { id: 'z15e-zynq7000', revision: '26', digest: 'sha256:aaa' },
          bootId: 'boot-1',
          osVersion: '2.2.0',
          channel: 'stable',
          phase: 'available',
          updateAvailable: true,
          lastCheckedUnix: 1735700123,
          autoCheckIntervalSecs: 21600,
          latest: { revision: '27', release: '27', version: '2.2.1', channel: 'stable', isCurrent: false, canApply: false, canReboot: false }
        }, overrides);

        // 0. Hidden when unauthenticated
        authState = 'unauthenticated';
        boardSupport = makeSnap();
        renderBoardSupport();
        eq(get('update-available-popup').hidden, true, 'hidden when unauthenticated');

        authState = 'authenticated';
        authStatus = { username: 'viewer', role: 'viewer' };

        // 1. Not shown when updateAvailable is false
        boardSupport = makeSnap({ updateAvailable: false, phase: 'current' });
        renderBoardSupport();
        eq(get('update-available-popup').hidden, true, 'hidden when updateAvailable is false');
        eq(get('os-last-checked').hidden, false, 'last checked timestamp visible');
        ok(get('os-last-checked').textContent.includes('Last checked:'), 'last checked text rendered');

        // 2. Appears when updateAvailable is true with latest version 2.2.1 / release 27
        boardSupport = makeSnap();
        renderBoardSupport();
        eq(get('update-available-popup').hidden, false, 'popup visible for 2.2.1');
        eq(get('update-popup-title').textContent, 'UNA OS 2.2.1 available', 'popup title shows version');
        eq(get('update-popup-versions').textContent, '2.2.0 → 2.2.1', 'popup subtitle shows transition');
        eq(get('update-popup-channel').textContent, 'stable', 'popup channel pill');

        // 3. Hidden when applying / rebooting / staged
        for (const p of ['downloading', 'verifying', 'writing', 'staged', 'rebooting']) {
          boardSupport = makeSnap({ phase: p });
          renderBoardSupport();
          eq(get('update-available-popup').hidden, true, 'hidden during phase ' + p);
        }

        // 4. Hidden when already on UNA -> Updates tab
        boardSupport = makeSnap();
        main.dataset.view = 'components';
        location.pathname = '/overview/components';
        location.search = '?tab=updates';
        location.href = 'http://local/overview/components?tab=updates';
        renderBoardSupport();
        eq(get('update-available-popup').hidden, true, 'hidden on UNA -> Updates tab');

        // Return to Overview -> popup shows again
        main.dataset.view = 'summary';
        location.pathname = '/overview/summary';
        location.search = '';
        location.href = 'http://local/overview/summary';
        renderUpdatePopup();
        eq(get('update-available-popup').hidden, false, 'visible again on Overview');

        // 5. Clicking "Don't show until next version" persists una_dismissed_update_key and hides popup
        get('update-popup-dismiss').click();
        eq(localStorage.getItem('una_dismissed_update_key'), 'stable:27:2.2.1', 'dismiss key persisted');
        eq(get('update-available-popup').hidden, true, 'popup hidden after dismiss');

        // Subsequent renders for 2.2.1 remain hidden
        renderBoardSupport();
        eq(get('update-available-popup').hidden, true, 'popup stays hidden for dismissed 2.2.1');

        // 6. Newer version 2.2.2 (release 28) arrives -> popup reappears automatically
        boardSupport = makeSnap({
          latest: { revision: '28', release: '28', version: '2.2.2', channel: 'stable', isCurrent: false, canApply: false, canReboot: false }
        });
        renderBoardSupport();
        eq(get('update-available-popup').hidden, false, 'popup reappears for newer 2.2.2');
        eq(get('update-popup-title').textContent, 'UNA OS 2.2.2 available', 'title updated to 2.2.2');
        eq(get('update-popup-versions').textContent, '2.2.0 → 2.2.2', 'transition updated to 2.2.2');

        // 7. Clicking "Go to Updates" navigates to UNA -> Updates and hides popup without overwriting dismissed key
        get('update-popup-goto').click();
        eq(location.pathname, '/overview/components', 'navigated to components');
        eq(location.search, '?tab=updates', 'navigated to updates tab');
        eq(get('update-available-popup').hidden, true, 'popup hidden after go to updates');
        eq(localStorage.getItem('una_dismissed_update_key'), 'stable:27:2.2.1', 'go-to does not overwrite dismissed key');
      }
      contract().then(() => { globalThis.result = 'ok'; }, e => { globalThis.result = String(e); });
    "#;
    run_browser_checks(checks);
}
