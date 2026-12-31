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
        eq(get('chip-table-heading').children.length,8,'exact 8 columns without duplicates');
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
