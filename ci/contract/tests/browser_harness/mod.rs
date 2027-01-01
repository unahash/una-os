// SPDX-License-Identifier: AGPL-3.0-only
use boa_engine::{Context, Source};
use std::{fs, path::Path};

pub(crate) const RUSSIAN_FIRMWARE_UNITS: &str = include_str!("../fixtures/ru.json");

pub(crate) fn r100_reference() -> serde_json::Value {
    serde_json::from_str(include_str!("../../../r100-summary-reference.json")).unwrap()
}

pub(crate) fn run_browser_checks(checks: &str) {
    run_browser_checks_for_locale(checks, "en");
}

pub(crate) fn run_browser_checks_for_locale(checks: &str, locale: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let messages = fs::read_to_string(root.join(format!("ui/web/locales/{locale}.json"))).unwrap();
    let common = fs::read_to_string(root.join("ui/web/common.js")).unwrap();
    let boards = fs::read_to_string(root.join("ui/web/boards.js")).unwrap();
    let history = fs::read_to_string(root.join("ui/web/history.js")).unwrap();
    let operating = fs::read_to_string(root.join("ui/web/operating.js")).unwrap();
    let scanner = fs::read_to_string(root.join("ui/web/scanner.js")).unwrap();
    let stabilization = fs::read_to_string(root.join("ui/web/stabilization.js")).unwrap();
    let services = fs::read_to_string(root.join("ui/web/services.js")).unwrap();
    let app = fs::read_to_string(root.join("ui/web/app.js")).unwrap();
    let bootstrap = "restoreView();\nwindow.setInterval(refresh, 5000);";
    assert_eq!(app.matches(bootstrap).count(), 1, "UI bootstrap changed");
    let app = app.replacen(bootstrap, "", 1);
    let fake_dom = r#"
      class Element {
        constructor(){ this._id=''; this.style={}; this.dataset={}; this.children=[]; this.textContent=''; this.hidden=false; this.value=''; this.attributes={}; this.events={}; const classes=new Set(); this.classList={toggle(name,force){if(force===undefined)force=!classes.has(name);if(force)classes.add(name);else classes.delete(name);return force},contains(name){return classes.has(name)},add(name){classes.add(name)},remove(name){classes.delete(name)}}; }
        get id(){return this._id} set id(v){this._id=String(v??''); if(this._id)nodes.set(this._id,this)}
        append(...xs){this.children.push(...xs)} replaceChildren(...xs){this.children=xs}
        setAttribute(k,v){this.attributes[k]=String(v)} getAttribute(k){return this.attributes[k]??null} removeAttribute(k){delete this.attributes[k]} addEventListener(k,fn){(this.events[k]??=[]).push(fn)} contains(){return false}
        dispatch(k,event={}){event.target??=this;event.preventDefault??=()=>{event.defaultPrevented=true};for(const fn of this.events[k]??[])fn(event)} focus(){document.activeElement=this} click(){this.dispatch('click',{button:0})} closest(){return this}
        querySelector(){return new Element()} querySelectorAll(){return []} getBoundingClientRect(){return {width:900,height:260}}
      }
      const nodes=new Map(); const get=id=>{if(!nodes.has(id))nodes.set(id,new Element()); return nodes.get(id)};
      const harnessMain=new Element(); harnessMain.dataset={view:'summary',summaryApi:'/api/v1/overview/summary',hashboardsApi:'/api/v1/overview/hashboards'};
      const links=['overview','boards'].map(name=>{let x=new Element(); x.dataset.view=name; x.href='http://local/overview/'+(name==='boards'?'hashboards':'summary'); return x});
      const navLinks=['overview','boards'].map(name=>{let x=new Element();x.dataset.goto=name;x.dataset.navRoute=name;x.href='http://local/overview/'+(name==='boards'?'hashboards':'summary')+'?scenario=empty&lang=ar';return x});
      get('una-nav-overview').hidden=true;
      const docEvents={};
      globalThis.document={documentElement:{lang:'en'},hidden:false,getElementById:get,createElement:()=>new Element(),createElementNS:()=>new Element(),createTextNode(value){const node=new Element();node.textContent=value;return node},addEventListener(k,fn){(docEvents[k]??=[]).push(fn)},querySelector(s){return s==='main[data-view]'?harnessMain:links[1]},querySelectorAll(s){if(s==='#scanner-boards-checks input[type="checkbox"]')return get('scanner-boards-checks').children.map(l=>l.children[0]).filter(Boolean);if(typeof s==='string'&&s.includes('scanner'))return [];return [...links,...navLinks]}};
      globalThis.Intl={NumberFormat:class { format(n){return String(n)} },DateTimeFormat:class { format(n){return String(n)} }};
      globalThis.matchMedia=()=>({matches:false}); globalThis.history={pushState(_state,_title,url){location.href=String(url);let path=location.href.split('?');location.pathname=path[0].replace(location.origin,'');location.search=path.length>1?'?'+path.slice(1).join('?'):''}};
      globalThis.location={origin:'http://local',pathname:'/overview/summary',search:'',hash:'',href:'http://local/overview/summary'};
      globalThis.URLSearchParams=class { constructor(value=''){this.values=new Map();for(const part of String(value).replace(/^\?/, '').split('&'))if(part){const [k,v='']=part.split('=');this.values.set(k,v)}} get(k){return this.values.get(k)??null} set(k,v){this.values.set(k,String(v))} delete(k){this.values.delete(k)} toString(){return [...this.values].map(([k,v])=>k+'='+v).join('&')} };
      globalThis.URL=class {constructor(path,base='http://local'){const full=String(path).startsWith('http')?String(path):base+String(path);const [p,q='']=full.split('?');this.pathname=p.replace(/^https?:\/\/[^/]+/,'');this.searchParams=new URLSearchParams(q);this.origin=base}get href(){const q=this.searchParams.toString();return this.origin+this.pathname+(q?'?'+q:'')}};
      globalThis.AbortController=class { constructor(){this.signal={}} abort(){} };
      const storageBacking=new Map(); globalThis.localStorage={getItem(k){return storageBacking.has(String(k))?storageBacking.get(String(k)):null},setItem(k,v){storageBacking.set(String(k),String(v))},removeItem(k){storageBacking.delete(String(k))},clear(){storageBacking.clear()}};
      globalThis.window=globalThis;
      Object.assign(globalThis,{setTimeout(){return 1},clearTimeout(){},setInterval(){return 1},clearInterval(){},addEventListener(){},scrollTo(){}});
      globalThis.Option=class extends Element {};
      globalThis.fixture={widgets:[]}; globalThis.fetch=async()=>({ok:!fixture.error,json:async()=>fixture});
    "#;
    let reference = r100_reference();
    let reference_unit = &reference["mining"]["expected"]["hashrate"]["unit"];
    let setup = format!(
        "document.documentElement.lang={};get('locale-messages').textContent={};const firmwareUnits={RUSSIAN_FIRMWARE_UNITS};const firmwareReferenceUnit={reference_unit};",
        serde_json::to_string(locale).unwrap(),
        serde_json::to_string(&messages).unwrap()
    );
    let script = format!(
        "{fake_dom}\n{setup}\n{common}\n{boards}\n{history}\n{operating}\n{scanner}\n{stabilization}\n{services}\n{app}\n{checks}"
    );
    let mut context = Context::default();
    context
        .eval(Source::from_bytes(script.as_bytes()))
        .expect("execute original browser assets");
    context.run_jobs();
    let result = context
        .eval(Source::from_bytes("result"))
        .expect("read result");
    assert_eq!(
        result
            .to_string(&mut context)
            .unwrap()
            .to_std_string_escaped(),
        "ok"
    );
}
