import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const html = fs.readFileSync(new URL("../app/panel.html",import.meta.url),"utf8");
const web = fs.readFileSync(new URL("../app/web-panel.mjs",import.meta.url),"utf8");
function range(source,start,end) {
  const i=source.indexOf(start), j=source.indexOf(end,i+1);
  assert.ok(i>=0 && j>i);
  return source.slice(i,j);
}

// Exercise the actual handlers with an in-process request adapter. No
// listener, socket, MCP subprocess, avatar lookup or saved settings.
function server(token) {
  const result = { calls:[] };
  const section = range(web,"const HOST =","class McpBridge")+
    range(web,"const server = http.createServer","function stopPanel()");
  const environment = {
    URL, process:{env:{HEPCAT_WEB_TOKEN:token}}, PANEL_HTML_PATH:"panel.html",
    fs:{readFileSync:()=>html}, randomBytes:()=>Buffer.from("synthetic"),
    http:{createServer:handler=>{result.handler=handler;}},
    readJsonBody:req=>JSON.parse(req.body),
    bridge:{async callTool(name,args) {
      result.calls.push([name,args]);
      return {structuredContent:{ok:true}};
    }},
    serveCachedAvatar(res) { res.writeHead(200,{}); res.end("image"); },
  };
  vm.runInNewContext(section,environment);
  result.request = async (url,options={}) => {
    const host="localhost:8091";
    const headers={host};
    for(const [key,value] of Object.entries(options.headers||{})) headers[key.toLowerCase()]=value;
    let status, body, metadata;
    await result.handler({method:options.method||"GET",url,body:options.body,headers},{
      writeHead(n,h){ status=n; metadata=h; }, end(data){ body=data; }
    });
    return {status,ok:status>=200 && status<300,body,metadata,
      json:()=>JSON.parse(body),blob:()=>({type:"image/jpeg",size:130})};
  };
  return result;
}

function browser(rendered, fetch) {
  const extracted=range(rendered,'<script type="module" nonce=',"</script>");
  const code=extracted.slice(extracted.indexOf(">")+1);
  new vm.Script(code);
  const events=()=>({listeners:{},addEventListener(type,handler){this.listeners[type]=handler;}});
  const window=events(), input=Object.assign(events(),{focus(){},value:""}), submit=events();
  const dialog=Object.assign(events(),{open:false,showModal(){this.open=true;},close(){this.open=false;}});
  const message={};
  const elements={webLogin:dialog,webAccessKey:input,webLoginSubmit:submit,webLoginError:message};
  class FileReader {
    readAsDataURL() {this.result="data:image/jpeg;base64,dGVzdA=="; this.onload(); }
  }
  const app=vm.runInNewContext(code.slice(0,code.indexOf("    const app = new App"))+
    "const app = new App();\n"+range(code,"function setAvatarSource(","function createAvatarEl(")+
    "({app,setAvatarSource})",{window,fetch,document:{getElementById:key=>elements[key]},FileReader});
  return {...app,dialog,window,input,message,
    async login(value){ input.value=value; await submit.listeners.click(); assert.equal(input.value,""); }};
}

test("unconfigured and embedded panels keep their original connection and image paths",async()=>{
  const panel=server("");
  const page=await panel.request("/");
  assert.doesNotMatch(page.body,/id="webLogin"|createPanelAccess|webAccessKey/);
  assert.equal((await panel.request("/api/tool",{method:"HEAD"})).status,404);
  const {app,setAvatarSource}=browser(page.body,(url,options)=>{
    assert.equal(options.headers.Authorization,undefined);
    return panel.request(url,options);
  });
  assert.equal(await app.connect(),true);
  await app.callServerTool({name:"qq_get_status"});
  assert.equal(panel.calls[0][1].includeAvatars,false);
  const image={};
  setAvatarSource(image,"/api/avatar/user/100001");
  assert.equal(image.src,"/api/avatar/user/100001");
  assert.ok(!html.includes('id="webLogin"'));
  assert.equal((await panel.request("/api/tool",{method:"POST",body:'{"name":"qq_group_admin"}'})).status,403);
});

test("token login protects tool calls and both avatar paths without persisting credentials",async()=>{
  const key="fixture-only-a1";
  let panel=server(key);
  const page=await panel.request("/");
  assert.equal(page.status,200);
  assert.ok(!page.body.includes(key));
  assert.match(page.body,/id="webAccessKey" type="password" autocomplete="off"/);
  assert.match(page.metadata["Content-Security-Policy"],/frame-ancestors 'none'/);
  const gate=range(page.body,"function createPanelAccess()","class App");
  assert.doesNotMatch(gate,/sessionStorage|localStorage|indexedDB|\.cookie\b|console\.|\.searchParams/);
  assert.equal((await panel.request("/api/tool?token="+key,{method:"HEAD"})).status,403);
  assert.equal((await panel.request("/api/tool",{method:"HEAD",
    headers:{origin:"http://example.invalid",authorization:"Bearer "+key}})).status,403);
  assert.equal((await panel.request("/api/avatar/user/100002")).status,403);
  const seen=[];
  const ui=browser(page.body,(url,options)=>{
    assert.match(url,/^\/api\/(?:tool|avatar\/(?:user|group)\/\d+)$/);
    assert.equal(options.mode,"same-origin");
    assert.equal(options.redirect,"error");
    assert.equal(options.cache,"no-store");
    assert.equal(options.credentials,"omit");
    assert.ok(!String(options.body).includes(key));
    seen.push([url,options.headers.Authorization]);
    return panel.request(url,options);
  });
  const connected=ui.app.connect();
  assert.ok(ui.dialog.open);
  await ui.login("wrong");
  assert.ok(ui.dialog.open);
  assert.match(ui.message.textContent,/无效/);
  assert.equal(panel.calls.length,0);
  await ui.login(key);
  assert.equal(await connected,true);
  assert.ok(!ui.dialog.open);
  assert.equal(panel.calls.length,0);
  await ui.app.callServerTool({name:"qq_get_status"});
  assert.equal(panel.calls.length,1);
  assert.equal(panel.calls[0][1].includeAvatars,false);
  for (const kind of ["group","user"]) {
    const image={};
    ui.setAvatarSource(image,"/api/avatar/"+kind+"/100002");
    await new Promise(resolve=>setImmediate(resolve));
    assert.match(image.src,/^data:image\/jpeg/);
  }
  const prior=seen.length;
  assert.equal(ui.app.setPanelAvatar({},"https://example.invalid/api/avatar/group/100002"),false);
  assert.equal(seen.length,prior);
  assert.ok(seen.slice(1).every(([,header])=>header==="Bearer "+key));
  // A failed write must be retried by a human, never replayed on re-login.
  panel=server("fixture-only-a2");
  await assert.rejects(ui.app.callServerTool({name:"qq_config_update"}),/已失效/);
  assert.ok(ui.dialog.open);
  await ui.login("fixture-only-a2");
  assert.equal(panel.calls.length,0);
  await ui.app.callServerTool({name:"qq_get_status"});
  assert.equal(panel.calls.length,1);
  ui.window.listeners.pagehide();
  await assert.rejects(ui.app.callServerTool({name:"qq_get_status"}),/令牌/);
  assert.equal(panel.calls.length,1);
});
