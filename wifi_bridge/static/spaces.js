"use strict";
// Five spaces (PLANCHE-BRIDGE-UI-01): Home, Telescopes, Mounts, Cameras, Bridge.
// One card per device with the action of the moment and a ⋯ menu for the rest.
// Writes reuse the app.js paths (save, scopeAction, openEditor…), so CSRF,
// revisions, confirmations and the sign-out reset stay where they were.
const SPACE_ICONS={
  scope:'<path d="M3 13 17 6l2.5 5L5.5 18z"/><path d="M17 6l3-1.5M10 16l-3 6M11.5 16l4 6M6 22h12"/>',
  mount:'<circle cx="12" cy="6" r="2.5"/><path d="M12 8.5v4M12 12.5 6 21M12 12.5 18 21M12 12.5V21"/><path d="M14.5 5.5 20 3"/>',
  camera:'<path d="M4 8h3l2-2.5h6L17 8h3v11H4z"/><circle cx="12" cy="13.5" r="3.5"/>',
  wifi:'<path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.5a9.5 9.5 0 0 1 13 0M8.7 15.8a5 5 0 0 1 6.6 0"/><path d="M12 19.2h.01"/>',
  home:'<path d="M3 12 12 5l9 7"/><path d="M8.5 15.5a5 5 0 0 1 7 0M10.5 18h3"/>',
  usb:'<path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v4"/>',
  copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
  more:'<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3.2"/>'
};
function spaceIcon(name,cls="icon"){
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");svg.setAttribute("stroke-width","1.8");
  svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");svg.setAttribute("aria-hidden","true");svg.setAttribute("focusable","false");
  svg.setAttribute("class",cls);svg.innerHTML=SPACE_ICONS[name];return svg;
}
const LINK_TAGS={wifi:["wifi","Wi-Fi"],home:["home","Home Wi-Fi"],usb:["usb","USB cable"]};
function linkTag(kind){const [icon,label]=LINK_TAGS[kind],tag=node("span",undefined,"ltag "+kind);tag.append(spaceIcon(icon),node("span",t(label)));return tag;}
function statusLine(tone,text,id){
  const line=node("p",undefined,"st "+tone);if(id)line.id=id;
  if(tone==="busy"){const spin=node("span",undefined,"spin");spin.setAttribute("aria-hidden","true");line.append(spin);}
  else{const dot=node("span",undefined,"dot "+tone);dot.setAttribute("aria-hidden","true");line.append(dot);}
  line.append(node("span",text));return line;
}
const isMountProfile=p=>pluginById(p.kind)?.category==="mount";
const demandIds=mounts=>pluginCatalog.filter(p=>p.discovery.engine!=="none"&&(p.category==="mount")===mounts).map(p=>p.id);
function liveProfile(s,id){return (s.telescopes||[]).find(row=>row.id===id)||{};}
function profileGroup(s,p,live,groups){return (live.connected?[...groups.values()].find(g=>g.device?.name===live.interface):null)||groups.get(p.mac)||{available:false,number:0};}
function slotOccupant(s,mac,group){
  return s.config.telescopes.find(p=>(p.enabled&&p.mac===mac)||(liveProfile(s,p.id).connected&&liveProfile(s,p.id).interface===group.device?.name));
}
// Wi-Fi in one sentence: adapters, and how many devices can use Wi-Fi at once.
function wifiPlan(s){
  const groups=connectionGroups(s),wired=wiredHomePath(s),slots=[];let total=0,used=0;
  for(const device of s.devices){
    const group=groups.get(device.mac);
    if(device.mac===s.config.home.mac&&s.config.home.ssid&&!wired){slots.push({title:t("Home Wi-Fi"),sub:s.config.home.ssid,kind:"res"});continue;}
    if(configuredRadioRole(s,device.mac)==="hotspot"){slots.push({title:t("Hotspot"),sub:t("for your phone"),kind:"res"});continue;}
    // A hotspot started on a shared adapter holds that device slot for now.
    if(group?.reserved){total++;used++;slots.push({title:t("Hotspot"),sub:t("for your phone"),kind:"use"});continue;}
    if(group&&!group.reserved){
      total++;const occupant=slotOccupant(s,device.mac,group);
      if(occupant){used++;slots.push({title:occupant.name,sub:t("in use"),kind:"use"});}
      else slots.push({title:t("Free"),sub:t("for a device"),kind:"free"});
      continue;
    }
    slots.push({title:t("Reserved"),sub:adapterLabel(device),kind:"res"});
  }
  const rank={res:0,use:1,free:2};slots.sort((a,b)=>(a.title===t("Home Wi-Fi")?-1:0)-(b.title===t("Home Wi-Fi")?-1:0)||rank[a.kind]-rank[b.kind]);
  const hotspotReserved=s.devices.some(d=>configuredRadioRole(s,d.mac)==="hotspot");
  const hotspotWaits=(s.config.connection_mode||"private")==="private"&&!s.hotspot?.active&&!hotspotReserved&&!!s.config.hotspot?.enabled&&total>0;
  const adapters=s.devices.length;
  const title=adapters===1?t("1 Wi-Fi adapter"):t("{count} Wi-Fi adapters",{count:adapters});
  let sentence=total===0?t("No device can use Wi-Fi now."):total===1?t("1 device at once."):t("{count} devices at once.",{count:total});
  if(hotspotWaits)sentence+=" "+t(total===1?"The hotspot starts when that slot is free.":"The hotspot starts when a slot is free.");
  return {adapters,title,sentence,slots,total,used,full:adapters>0&&(total===0||used>=total)};
}
function renderWifi(s){
  const plan=wifiPlan(s);
  $("wifi-title").textContent=plan.title;$("wifi-sentence").textContent=plan.sentence;
  $("wifi-usage").textContent=t("{used} of {total} in use",{used:plan.used,total:plan.total});$("wifi-usage").hidden=!plan.total;
  const slots=plan.slots.map(slot=>{const cell=node("div",undefined,"slot "+slot.kind);cell.append(node("b",slot.title),node("span",slot.sub));return cell;});
  const signature=JSON.stringify(plan.slots);if($("wifi-slots").dataset.signature!==signature){$("wifi-slots").replaceChildren(...slots);$("wifi-slots").dataset.signature=signature;}
  $("wifi-full").hidden=!plan.full;
  $("bridge-adapters-summary").textContent=plan.title+" · "+plan.sentence.split(". ")[0].replace(/\.$/,"");
  return plan;
}
// --- Device cards ---------------------------------------------------------
function addressBox(label,host,port,id){
  const box=node("div",undefined,"addr"),text=node("div",undefined,"grow"),value=host+":"+port;
  text.append(node("span",label,"l"),node("code",port?host+" · "+t("port {port}",{port}):host));
  const copy=node("button",undefined,"ghost copy");copy.type="button";copy.id=id;copy.append(spaceIcon("copy"),node("span",t("Copy")));
  copy.setAttribute("aria-label",t("Copy address {address}",{address:port?value:host}));copy.addEventListener("click",()=>copyEndpoint(port?value:host,copy));
  box.append(text,copy);return box;
}
function moreMenu(id,name,items){
  const menu=node("details",undefined,"more-menu");menu.id=id;
  const summary=node("summary",undefined,"icon-button");summary.setAttribute("aria-label",t("More actions for {name}",{name}));summary.append(spaceIcon("more"));
  const panel=node("div",undefined,"menu-panel");panel.setAttribute("role","menu");
  for(const [key,label,action,danger] of items){
    const item=node("button",label,danger?"danger":"");item.type="button";item.id=id+"-"+key;item.setAttribute("role","menuitem");
    item.addEventListener("click",()=>{menu.open=false;action(item);});panel.append(item);
  }
  menu.append(summary,panel);return menu;
}
function cardHead(card,icon,name,sub,tags,menu){
  const head=node("div",undefined,"row top"),ico=node("span",undefined,"ico");ico.append(spaceIcon(icon));
  const text=node("div",undefined,"grow"),title=node("h3",name);title.id=card.id+"-title";card.setAttribute("aria-labelledby",title.id);
  const meta=node("p",undefined,"meta");meta.append(node("span",sub),...tags);text.append(title,meta);
  head.append(ico,text);if(menu)head.append(menu);card.append(head);
}
function openNightSettings(p){openEditor(p);requestAnimationFrame(()=>{const target=p.kind==="seestar"?$("maker-key-section"):$("session-settings");target?.scrollIntoView({block:"center"});});}
function nightKeyRow(p){
  if(p.kind!=="seestar"||makerSessionKeyState==="verified")return null;
  const row=node("div",undefined,"night"),text=node("div",undefined,"grow");
  text.append(node("strong",t("Night data")),node("p",t(makerSessionKeyState==="unverified"?"Key not yet confirmed":makerSessionKeyState==="refused"?"The Seestar refused this key":"Position only. Stacking data needs the Seestar key."),"hlp"));
  const key=node("button",t("Get the key"),"secondary compact");key.type="button";key.id="card-"+p.id+"-key";key.setAttribute("aria-label",t("Get the key")+" · "+p.name);
  key.addEventListener("click",()=>{openEditor(p);$("maker-key-section").scrollIntoView({block:"center"});$("maker-key-fetch").focus();});
  row.append(text,key);return row;
}
function nightSummary(p,recent){
  const row=node("div",undefined,"night"),text=node("div",undefined,"grow"),last=recent[0];
  text.append(node("strong",t("Night data")),node("p",new Date(last.started).toLocaleDateString(BridgeI18n.locale)+" · "+(last.frames_accepted===null&&last.frames_rejected===null?t("No frame readings."):t("{kept} kept · {rejected} rejected",{kept:last.frames_accepted??"—",rejected:last.frames_rejected??"—"})),"hlp"));
  row.append(text);return row;
}
function freeSlot(s){
  const groups=connectionGroups(s);
  return [...groups].find(([mac,g])=>g.available&&!g.reserved&&g.device&&!pendingRadios.has(mac)&&!slotOccupant(s,mac,g))?.[0]||null;
}
function connectDevice(p,button){
  if(!state||!accessReady)return;
  const mac=freeSlot(state);
  if(mac)requestConnection(p,mac,button);else openConnectionChoice(p,button,false);
}
function wifiDeviceCard(p,s,groups){
  const live=liveProfile(s,p.id),group=profileGroup(s,p,live,groups),mount=isMountProfile(p);
  const card=node("article",undefined,"card device-card");card.id="instrument-"+p.id;card.dataset.profileId=p.id;card.dataset.connection=String(group.number);
  const items=[["edit",t("Edit"),()=>openEditor(p)],
    ["lock",t(p.owner_locked?"Stop keeping it connected":"Keep connected tonight"),()=>openProtection("owner_lock",p.id,{locked:!p.owner_locked})],
    ...((live.connected||p.enabled)&&[...groups].some(([mac,g])=>mac!==p.mac&&g.available&&!g.reserved&&!pendingRadios.has(mac))?[["move",t("Move to another Wi-Fi adapter"),item=>openConnectionChoice(p,item.closest(".more-menu").querySelector("summary"))]]:[]),
    ["night",t("Night data settings"),()=>openNightSettings(p)],
    ["nights",t("All nights"),item=>openSessionHistory(p,item.closest(".more-menu").querySelector("summary"))],
    ["details",t("Connection details"),item=>{profileInfoOpener=item.closest(".more-menu").querySelector("summary").id||null;profileInfoId=p.id;profileInfoSignature="";renderProfileInfo();$("profile-info").showModal();}],
    ["remove",t("Remove"),item=>{if(confirm(t("Delete the profile {name} and its saved password?",{name:p.name})))scopeAction(p.id,"delete",item);},true]];
  cardHead(card,mount?"mount":"scope",p.name,instrumentKind(p.kind),[linkTag("wifi")],moreMenu("instrument-"+p.id+"-menu",p.name,items));
  card.querySelector(".more-menu summary").id="instrument-"+p.id+"-info";
  const statusId="simple-status-"+group.number+"-"+p.id;
  let tone="off",text=t("Not connected");
  if(live.retry_blocked){tone="warn";text=t("Check Wi-Fi password");}
  else if(live.connected){
    if(live.service?.state==="not_answering"){tone="warn";text=t("Wi-Fi connected · not answering");}
    else if(!live.relay_ready){tone="warn";text=simpleStatus(p,live,s,group.available);}
    else if(live.state==="waiting_service"){tone="busy";text=t("Connected · instrument service starting…");}
    else{tone="ok";text=t("Connected");}
  }else if(p.enabled){const message=simpleStatus(p,live,s,group.available);tone=["conflict","invalid_ip","error"].includes(live.state)||live.reason?.startsWith("ISOLATION_")||!group.available?"warn":"busy";text=message;}
  if(p.owner_locked)text+=" · "+t("Kept connected tonight");
  card.append(statusLine(tone,text,statusId));
  if(live.connected&&p.kind==="seestar"&&live.seestar_proxy)card.append(node("p",t("Search for the telescope in the Seestar app."),"hlp"));
  const paths=instrumentPaths(p.id),primary=paths.find(path=>path.host===location.hostname&&!path.requires_client_route)||paths.find(path=>!path.requires_client_route)||paths[0];
  if(live.connected&&live.dwarf_proxy&&primary)card.append(node("p",t("Connect by IP in DWARFLAB: {ip}",{ip:primary.host}),"hlp"));
  if(!primary&&(live.connected||p.enabled))card.append(node("p",t(endpointInventory?"No confirmed app endpoint.":"App addresses are unavailable. They update automatically."),"small"));
  if(primary){
    card.append(addressBox(t(p.kind==="seestar"?"Other apps use":"Your app connects to"),primary.host,primary.port,"endpoint-copy-"+p.id+"-0"));
    if(primary.requires_client_route)card.append(node("p",t("Requires a route from your app’s network."),"small"));
  }
  if(p.kind!=="dwarf"&&live.native_proxy_reason==="NATIVE_PROXY_CONFLICT")card.append(node("p",t("Another device uses these app ports. Use its direct address or disconnect the other device."),"small"));
  if(p.kind==="dwarf"&&live.native_proxy_reason==="NATIVE_PROXY_CONFLICT")card.append(node("p",t("DWARF Pi proxy unavailable: another instrument owns the required ports. Direct target routing may still work."),"small"));
  if(mount&&live.connected)card.append(node("p",t("Kept connected while it moves or guides."),"hlp"));
  if(p.kind==="vespera"&&(s.config.connection_mode||"private")==="private"){
    const row=node("div",undefined,"night"),note=node("p",t("Singularity needs a route on your home router. On the bridge hotspot, it needs none."),"hlp grow");
    const use=node("button",t("Use the bridge hotspot"),"secondary compact");use.type="button";use.id="instrument-"+p.id+"-hotspot";
    use.addEventListener("click",()=>switchMode("hotspot_shared",t("Switch to Hotspot with Internet? Your phone then joins the bridge hotspot to use Singularity.")));
    row.append(note,use);card.append(row);
  }
  const data=cardTelemetry?.card_data?.[p.id],recent=data?.recent||[],readings=Object.keys(data?.readings||{}).length;
  if(live.connected&&!live.retry_blocked&&(readings||recent.length))card.append(renderSessionBlock(p,!!recent[0]));
  else{
    if(recent.length)card.append(nightSummary(p,recent));
    const key=nightKeyRow(p);if(key)card.append(key);
  }
  const guard=connectionGuard(p,s);
  if(live.connected&&["protected","warning","waiting","active"].includes(guard.state)&&!p.owner_locked){const summary=node("p",guard.label,"small connection-guard");summary.dataset.guardState=guard.state;card.append(summary);}
  if(!live.connected&&!p.enabled&&!freeSlot(s)&&s.devices.length)card.append(node("p",t("All Wi-Fi slots are in use. Connecting asks which device to free."),"small warn-text"));
  const actions=node("div",undefined,"btns");
  if(live.retry_blocked){
    const edit=node("button",t("Edit password"),"");edit.type="button";edit.id="simple-connect-"+group.number+"-"+p.id;
    edit.setAttribute("aria-label",t("Edit Wi-Fi password for {name}",{name:p.name}));edit.addEventListener("click",()=>{openEditor(p);$("network-password").focus();});
    const disconnect=node("button",t("Disconnect"),"secondary");disconnect.type="button";disconnect.id="simple-disconnect-"+group.number+"-"+p.id;disconnect.disabled=pendingRadios.has(p.mac);
    disconnect.addEventListener("click",()=>scopeAction(p.id,"disconnect",disconnect));actions.append(edit,disconnect);
  }else if(live.connected||p.enabled){
    const stop=node("button",t(live.connected?"Disconnect":"Cancel"),"secondary connection-action");stop.type="button";stop.id="simple-connect-"+group.number+"-"+p.id;
    stop.disabled=pendingRadios.has(p.mac);stop.setAttribute("aria-label",t("Disconnect {name}",{name:p.name}));stop.setAttribute("aria-describedby",statusId);
    stop.addEventListener("click",()=>scopeAction(p.id,"disconnect",stop));actions.append(stop);
  }else{
    const connect=node("button",t("Connect"),"connection-action");connect.type="button";connect.id="simple-connect-0-"+p.id;
    connect.setAttribute("aria-label",t("Connect {name}",{name:p.name}));connect.setAttribute("aria-describedby",statusId);
    connect.disabled=!s.management?.paths?.length||![...groups].some(([mac,g])=>g.available&&!g.reserved&&!pendingRadios.has(mac));
    connect.addEventListener("click",()=>connectDevice(p,connect));actions.append(connect);
  }
  if(recent.length&&!(live.connected&&(readings||recent.length))){const nights=node("button",t("All nights"),"ghost");nights.type="button";nights.id="session-history-"+p.id;nights.addEventListener("click",()=>openSessionHistory(p,nights));actions.append(nights);}
  card.append(actions);return card;
}
function stationCard(p,s){
  const live=(s.stations||[]).find(row=>row.id===p.id)||{},card=node("article",undefined,"card device-card");card.id="station-card-"+p.id;
  const items=[["edit",t("Edit"),()=>openStation(p)],["remove",t("Remove"),async()=>{if(!confirm(t("Remove the station instrument {name}?",{name:p.name})))return;try{const data=configPayload();data.stations=(data.stations||[]).filter(item=>item.id!==p.id);await save(data);}catch(e){error(e.message);}},true]];
  cardHead(card,"scope",p.name,instrumentKind(p.kind),[linkTag("home")],moreMenu("station-card-"+p.id+"-menu",p.name,items));
  const network=s.config.home.ssid||t("Hotspot");
  card.append(live.reachable==null?statusLine("busy",t("Looking for it on {network}…",{network})):live.reachable?statusLine("ok",t("Answering")):statusLine("off",t("Not answering")));
  card.append(node("p",t("This {kind} joins your home Wi-Fi. It needs no Wi-Fi slot on the bridge.",{kind:instrumentKind(p.kind)}),"hlp"));
  if(p.target_ip)card.append(addressBox(t("Your app connects to"),p.target_ip,0,"station-copy-"+p.id));
  return card;
}
function serialCard(m,s){
  const card=node("article",undefined,"card device-card");card.id="serial-card-"+m.id;
  const items=[["edit",t("Edit"),()=>openSerial(m)],["remove",t("Remove"),async()=>{if(!confirm(t("Remove the serial mount {name}?",{name:m.name})))return;try{await serialRequest("DELETE","/serial-mounts/"+m.id);error();await refresh();}catch(e){error(t(e.message));}},true]];
  cardHead(card,"mount",m.name,t("NexStar hand control"),[linkTag("usb")],moreMenu("serial-card-"+m.id+"-menu",m.name,items));
  card.append(m.adapter_present===false?statusLine("warn",t("Adapter missing")):m.client?statusLine("ok",t("In use by an app")):statusLine("ok",t("Plugged in · waiting for an app")));
  card.append(addressBox(t("Your app connects to"),location.hostname,m.tcp_port,"serial-copy-"+m.id));
  card.append(node("p",t("Plugged into the bridge with a USB cable. One app at a time."),"hlp"));
  return card;
}
function detectedCard(d){
  const card=node("article",undefined,"card device-card detected");card.id="detected-card-"+d.node.split("/").pop();
  const name=d.identification==="identified"?t("NexStar hand control {model}, version {version}",{model:d.identity.model_name||"",version:d.identity.hand_control_version||"?"}):[d.manufacturer,d.product].filter(Boolean).join(" ")||t("Serial adapter");
  cardHead(card,"mount",name,t("Not added yet"),[linkTag("usb")]);
  card.append(statusLine(d.identification==="identified"?"ok":"busy",t(d.identification==="identified"?"Plugged in · not added yet":d.identification==="not_identified"?"No answer from a NexStar hand control":"Hand control not read yet")));
  if(d.stable_kind==="by-path")card.append(node("p",t("Identified by its USB socket: always plug it into the same socket."),"small"));
  if(!d.can_add)card.append(node("p",t("Cannot be added: no stable link was found."),"small"));
  const actions=node("div",undefined,"btns"),add=node("button",t("Add"));add.type="button";add.id="detected-add-"+d.node.split("/").pop();add.disabled=!d.can_add;add.addEventListener("click",()=>openSerial(null,d));actions.append(add);
  if(d.identification!=="identified"){const read=node("button",t("Identify"),"ghost");read.type="button";read.addEventListener("click",async()=>{read.disabled=true;read.setAttribute("aria-busy","true");try{await serialRequest("POST","/serial-devices/identify",{device:d.stable_path});await refresh();}catch(e){error(t(e.message));}finally{read.disabled=false;read.removeAttribute("aria-busy");}});actions.append(read);}
  card.append(actions);return card;
}
let spacesSignature="";
function listBusy(){return instrumentPress||!!document.querySelector(".device-list .more-menu[open]");}
function renderDeviceLists(s){
  const groups=connectionGroups(s),profiles=s.config.telescopes;
  const signature=JSON.stringify([BridgeI18n.locale,profiles,s.telescopes,s.devices,s.management,s.stations,s.config.stations,s.serial_mounts,s.serial_detected,s.config.connection_mode,s.config.home.ssid,s.hotspot?.active,endpointInventory,stableTelemetry(cardTelemetry),makerSessionKeyState,[...pendingRadios],profiles.map(p=>connectionGuard(p,s))]);
  if(signature===spacesSignature||listBusy())return;spacesSignature=signature;
  const scopes=profiles.filter(p=>!isMountProfile(p)).map(p=>wifiDeviceCard(p,s,groups)).concat((s.config.stations||[]).map(p=>stationCard(p,s)));
  const mounts=profiles.filter(isMountProfile).map(p=>wifiDeviceCard(p,s,groups)).concat((s.serial_mounts||[]).map(m=>serialCard(m,s)),(s.serial_detected||[]).map(detectedCard));
  const focused=document.activeElement?.id;
  morphChildren($("telescope-list"),scopes);morphChildren($("mount-list"),mounts);
  $("telescopes-empty").hidden=!!scopes.length;$("mounts-empty").hidden=!!mounts.length;
  if(focused&&document.activeElement?.id!==focused){
    // The card action changes id with its state (Disconnect simple-connect-N-…, Connect simple-connect-0-…):
    // keep keyboard focus on the same card's action rather than dropping it to the page.
    const action=/^simple-connect-\d+-(.+)$/.exec(focused),profileId=action?.[1];
    const target=$(focused)||(profileId&&[...document.querySelectorAll('.device-list [id^="simple-connect-"]')].find(e=>e.id.replace(/^simple-connect-\d+-/,"")===profileId));
    target?.focus({preventScroll:true});
  }
}
// --- Home -----------------------------------------------------------------
function connectedRows(s){
  const rows=[];
  for(const p of s.config.telescopes){const live=liveProfile(s,p.id);if(live.connected)rows.push({href:"#"+(isMountProfile(p)?"mounts":"telescopes")+"?profile="+p.id,icon:isMountProfile(p)?"mount":"scope",name:p.name,link:"wifi",tone:live.relay_ready?"ok":"warn",text:t(live.relay_ready?"Connected":"Wi-Fi connected · forwarding unavailable")});}
  for(const p of s.config.stations||[]){const live=(s.stations||[]).find(row=>row.id===p.id);if(live?.reachable)rows.push({href:"#telescopes",icon:"scope",name:p.name,link:"home",tone:"ok",text:t("Answering")});}
  for(const m of s.serial_mounts||[])if(m.adapter_present!==false)rows.push({href:"#mounts",icon:"mount",name:m.name,link:"usb",tone:"ok",text:t(m.client?"In use by an app":"Plugged in")});
  for(const row of typeof cameraRows!=="undefined"?cameraRows:[])rows.push({href:"#cameras",icon:"camera",name:cameraName(row),link:"usb",tone:row.alpaca||row.indi?.state==="ready"?"ok":"off",text:t(row.alpaca||row.indi?.state==="ready"?"Ready for apps":cameraState(row))});
  return rows;
}
function renderHome(s,plan){
  const rows=connectedRows(s).map(row=>{const link=node("a",undefined,"kv link");link.href=row.href;const name=node("span",undefined,"grow name");name.append(spaceIcon(row.icon),node("span",row.name),linkTag(row.link));link.append(name,statusLine(row.tone,row.text));return link;});
  if(!rows.length)rows.push(node("p",t("Nothing is connected right now."),"small empty-line"));
  morphLeaves($("connected-now"),rows);
  const scopes=s.config.telescopes.filter(p=>!isMountProfile(p)),mounts=s.config.telescopes.filter(isMountProfile);
  const connected=list=>list.filter(p=>liveProfile(s,p.id).connected).length;
  const stations=s.config.stations||[],serial=s.serial_mounts||[];
  const scopeConnected=connected(scopes)+stations.filter(p=>(s.stations||[]).find(row=>row.id===p.id)?.reachable).length,scopeSaved=scopes.length+stations.length;
  const mountConnected=connected(mounts)+serial.filter(m=>m.client).length,mountSaved=mounts.length+serial.length;
  $("tile-telescopes-count").textContent=t("{count} connected",{count:scopeConnected})+" · "+t("{count} saved",{count:scopeSaved});
  $("tile-mounts-count").textContent=t("{count} connected",{count:mountConnected})+" · "+t("{count} saved",{count:mountSaved});
  const cams=typeof cameraRows!=="undefined"?cameraRows:[],ready=cams.filter(row=>row.alpaca||row.indi?.state==="ready").length;
  $("tile-cameras-count").textContent=cams.length?t("{count} ready for your apps",{count:ready}):t("No camera plugged in");
  const tags=(id,kinds)=>{const key=kinds.join();if($(id).dataset.kinds!==key||$(id).dataset.locale!==BridgeI18n.locale){$(id).replaceChildren(...kinds.map(linkTag));$(id).dataset.kinds=key;$(id).dataset.locale=BridgeI18n.locale;}};
  tags("tile-telescopes-links",[...(scopes.length?["wifi"]:[]),...(stations.length?["home"]:[])]);
  tags("tile-mounts-links",[...(mounts.length?["wifi"]:[]),...(serial.length||(s.serial_detected||[]).length?["usb"]:[])]);
  tags("tile-cameras-links",cams.length?["usb"]:[]);
  const wired=wiredHomePath(s);
  $("tile-bridge-detail").textContent=wired?t("Ethernet"):s.config.home.ssid?t("Home Wi-Fi {name}",{name:s.config.home.ssid}):t("No home Wi-Fi yet");
  const defaults=Object.values(s.default_credentials||{}).some(Boolean);
  $("tile-bridge-password").hidden=!defaults;
  $("nav-count-telescopes").textContent=scopeSaved?scopeConnected+"/"+scopeSaved:"";
  $("nav-count-mounts").textContent=mountSaved?mountConnected+"/"+mountSaved:"";
  $("nav-count-cameras").textContent=cams.length?String(cams.length):"";
  const online=t("Online");$("status-pill-text").textContent=online;$("status-pill").hidden=false;
  $("rail-pill-text").textContent=online+(s.config.home.ssid&&!wired?" · "+s.config.home.ssid:"");
}
// Rows only change text: keep the nodes so a press is never lost between polls.
function morphLeaves(container,rows){
  const html=rows.map(row=>row.outerHTML).join("");
  if(container.dataset.html===html)return;container.dataset.html=html;container.replaceChildren(...rows);
}
function renderBridgeSpace(s){
  const ap=s.hotspot||{},clients=ap.clients||[];
  $("bridge-hotspot-summary").textContent=ap.active?(s.setup_ssid||t("Hotspot"))+" · "+(clients.length===1?t("1 phone"):t("{count} phones",{count:clients.length})):t(["no_free_radio","connection_protected"].includes(ap.reason)?"Waiting for a free adapter":"Starts when needed");
  const defaults=Object.entries(s.default_credentials||{}).filter(([,value])=>value);
  $("password-card").classList.toggle("warn",!!defaults.length);
  $("password-title").dataset.i18n=defaults.length?"Still the default password":"Password";$("password-title").textContent=t($("password-title").dataset.i18n);
  $("default-warning").hidden=!defaults.length;$("default-warning").textContent=defaults.length?t("The default password 12345678 is public. Change it before regular use."):"";
}
// --- Automatic switching, one switch per space (Q6) ------------------------
function autoState(s,mounts){return !!s.config.auto_connect&&demandIds(mounts).some(id=>s.config.auto_policy?.[id+"_demand"]);}
let autoSpacePending=false;
function renderAutoSpaces(s){
  for(const [id,mounts] of [["auto-telescopes",false],["auto-mounts",true]]){
    const input=$(id);if(!autoSpacePending)input.checked=autoState(s,mounts);
    input.disabled=autoSpacePending||autoPreferencePending||s.connection_operation?.state==="running";
    input.closest(".toggle").querySelector(".spin").hidden=!autoSpacePending;
  }
}
async function toggleAutoSpace(mounts,input){
  if(!state||autoSpacePending)return;
  const enabling=input.checked,own=demandIds(mounts),other=demandIds(!mounts),old=state.config.auto_policy||{};
  const policy={quiet_seconds:120,cooldown_seconds:60,force_first_profile:false,protect_running_operations:false,night_reservations:true,...old};
  for(const plugin of pluginCatalog)if(plugin.discovery.engine!=="none")policy[plugin.id+"_demand"]=!!old[plugin.id+"_demand"];
  const wasOn=!!state.config.auto_connect;
  for(const id of own)policy[id+"_demand"]=enabling;
  if(enabling&&!wasOn)for(const id of other)policy[id+"_demand"]=false;
  const data=configPayload();data.auto_policy=policy;data.auto_connect=enabling||wasOn&&other.some(id=>policy[id+"_demand"]);
  if(own.some(id=>policy[id+"_demand"]&&!old[id+"_demand"])){
    if(!confirm(t("When an app searches, the bridge may disconnect a quiet device to connect this one. An unprotected exposure can be interrupted. Turn this on?"))){input.checked=!enabling;return;}
    data.acknowledge_interruption=true;
  }
  autoSpacePending=true;renderAutoSpaces(state);
  try{await save(data);}catch(failure){error(failure.message);}
  finally{autoSpacePending=false;if(state)render(state);}
}
// --- Connection mode, applied on touch -------------------------------------
function renderModeSegments(){
  const value=$("connection-mode").value;
  for(const button of $("connection-mode-segments").querySelectorAll("button")){button.setAttribute("aria-checked",String(button.dataset.mode===value));button.tabIndex=button.dataset.mode===value?0:-1;button.disabled=modePending;}
  $("connection-mode-spin").hidden=!modePending;
}
function switchMode(mode,question){
  if(!state||modePending||$("connection-mode").value===mode)return;
  if(!confirm(question||t("Change how your phone reaches the bridge? This page may reconnect after a few seconds.")))return;
  $("connection-mode").value=mode;modeDirty=true;renderConnectionMode(state);$("connection-mode-form").requestSubmit();
}
// --- Add a device (A5) ------------------------------------------------------
let addFlow={epoch:0,category:null,candidate:null,plug:null};
const ADD_PANELS=["add-kind","add-mount-kind","add-search","add-plug","add-name"];
function addPanel(panel,step,title,subtitle,values){
  for(const id of ADD_PANELS)$(id).hidden=id!==panel;
  $("add-step-2").className=step>=2?"on":"";$("add-step-3").className=step>=3?"on":"";
  if(values){delete $("add-title").dataset.i18n;$("add-title").textContent=t(title,values);}else{$("add-title").dataset.i18n=title;$("add-title").textContent=t(title);}
  $("add-subtitle").dataset.i18n=subtitle;$("add-subtitle").textContent=t(subtitle);
}
function openAdd(kind){
  if(!state||!accessReady)return;
  addFlow={epoch:addFlow.epoch+1,category:null,candidate:null,plug:null};localMessage("add-error","");$("add-error").hidden=true;
  addPanel("add-kind",1,"Add a device","What do you want to add?");
  if(!$("add-dialog").open)$("add-dialog").showModal();
  if(kind)chooseAdd(kind);else $("add-dialog").querySelector(".choice").focus();
}
function chooseAdd(kind){
  if(kind==="telescope")addSearch(false);
  else if(kind==="mount")addPanel("add-mount-kind",2,"Mount","How does it connect?");
  else if(kind==="mount-wifi")addSearch(true);
  else if(kind==="mount-usb")addPlug("serial");
  else if(kind==="camera")addPlug("camera");
}
function signalWord(value){return t(value>=70?"strong signal":value>=40?"good signal":"weak signal");}
async function addSearch(mounts){
  const epoch=++addFlow.epoch,session=csrf;addFlow.category=mounts?"mount":"telescope";
  addPanel("add-search",2,mounts?"Turn on your mount":"Turn on your telescope",mounts?"Keep it close to the bridge. Found mounts appear below.":"Keep it close to the bridge. Found telescopes appear below.");
  $("add-station-row").hidden=mounts;$("add-results").replaceChildren();$("add-search-again").hidden=true;
  $("add-search-status").querySelector(".spin").hidden=false;$("add-search-text").textContent=t(mounts?"Looking for mounts nearby…":"Looking for telescopes nearby…");
  try{
    const result=await wifiCandidates();
    if(epoch!==addFlow.epoch||session!==csrf||!$("add-dialog").open)return;
    const found=new Map();
    // Recognised makers first. An unknown network stays listed for telescopes
    // (it opens the full editor), never the home Wi-Fi itself.
    const known=item=>item.suggested?.kind&&item.suggested.kind!=="generic";
    for(const item of result.candidates){
      if(item.mode!=="wifi"||found.has(item.ssid)||item.ssid===state?.config.home.ssid)continue;
      if(known(item)?(pluginById(item.suggested.kind)?.category==="mount")===mounts:!mounts)found.set(item.ssid,item);
    }
    const rows=[...found.values()].sort((a,b)=>Number(known(b))-Number(known(a))).map(candidate=>{
      const row=node("div",undefined,"result"),ico=node("span",undefined,"ico"),text=node("div",undefined,"grow");ico.append(spaceIcon(mounts?"mount":"scope"));
      const plugin=pluginById(candidate.suggested.kind);
      text.append(node("strong",known(candidate)?candidate.suggested.name||t(plugin?.name||"Generic"):candidate.ssid),node("span",(known(candidate)?candidate.ssid:t("Unknown telescope type"))+" · "+signalWord(candidate.signal),"hlp"));
      if(known(candidate)&&plugin?.validation?.level==="unverified")text.append(node("span",t("Hardware not yet tested"),"small warn-text"));
      const saved=savedObservation(candidate),button=node("button",t(saved?"Added":"Add"),saved?"secondary compact":"compact");button.type="button";button.disabled=!!saved;
      button.addEventListener("click",()=>{if(epoch===addFlow.epoch)addName(candidate);});
      row.append(ico,text,button);return row;
    });
    $("add-results").replaceChildren(...rows);
    $("add-search-status").querySelector(".spin").hidden=true;
    $("add-search-text").textContent=result.scan_source==="cached"?t("All adapters are in use. Showing networks already known to the bridge; their current availability is not confirmed."):rows.length?t(mounts?"Mounts found nearby":"Telescopes found nearby"):t("Nothing found yet. Turn it on, wait a moment, then search again.");
  }catch(failure){
    if(epoch!==addFlow.epoch||session!==csrf)return;
    $("add-search-status").querySelector(".spin").hidden=true;$("add-search-text").textContent=discoveryError(failure);
  }finally{if(epoch===addFlow.epoch)$("add-search-again").hidden=false;}
}
function addName(candidate){
  addFlow.candidate=candidate;const plugin=pluginById(candidate.suggested.kind),name=candidate.suggested.name||candidate.ssid;
  if(!candidate.suggested.target_ip){$("add-dialog").close();chooseDetectedTelescope(candidate);return;}
  addPanel("add-name",3,"{name} found","Check the name, then add it.",{name});
  $("add-device-name").value=name;const open=!candidate.security||candidate.security==="--";
  $("add-password-row").hidden=open;$("add-device-password").value=open?"":candidate.suggested.password||"";$("add-device-password").required=!open;
  $("add-connect-now").checked=true;$("add-submit").textContent=t(plugin?.category==="mount"?"Add mount":"Add telescope");$("add-submit").disabled=false;
  localMessage("add-error","");$("add-error").hidden=true;$("add-device-name").focus();
}
async function submitAdd(event){
  event.preventDefault();const candidate=addFlow.candidate;if(!candidate||!state)return;
  const button=$("add-submit"),epoch=addFlow.epoch;button.disabled=true;button.setAttribute("aria-busy","true");$("add-error").hidden=true;
  const id="scope-"+crypto.getRandomValues(new Uint32Array(1))[0].toString(36),open=$("add-password-row").hidden;
  try{
    const data=configPayload();
    data.telescopes.push({id,name:$("add-device-name").value.trim(),kind:candidate.suggested.kind,ssid:candidate.ssid,bssid:candidate.bssid||"",password:open?"":$("add-device-password").value,open,hidden:false,mac:"",
      client_connect:true,auto_eligible:false,auto_replaceable:false,target_ip:candidate.suggested.target_ip,enabled:false});
    await save(data,false,true);
    if(epoch!==addFlow.epoch||!state)return;
    const profile=state.config.telescopes.find(p=>p.id===id),space=isMountProfile(profile||{kind:candidate.suggested.kind})?"mounts":"telescopes";
    $("add-dialog").close();location.hash="#"+space;
    if(profile&&$("add-connect-now").checked)requestAnimationFrame(()=>{const target=$("simple-connect-0-"+id);if(target)connectDevice(profile,target);});
  }catch(failure){if(epoch===addFlow.epoch){localMessage("add-error",failure.message);$("add-error").hidden=false;}}
  finally{button.disabled=false;button.removeAttribute("aria-busy");}
}
function addPlug(kind){
  addFlow.plug=kind;addFlow.epoch++;
  addPanel("add-plug",2,"Plug it into the bridge",kind==="camera"?"Use a USB cable. The bridge sees it in a few seconds.":"Connect the hand control to the bridge with its USB serial cable.");
  $("add-plug-text").textContent=t(kind==="camera"?"Watching the USB ports":"Waiting for the hand control…");
  renderAddPlug();
}
function renderAddPlug(){
  if(!addFlow.plug||!$("add-dialog").open||$("add-plug").hidden||!state)return;
  let rows=[];
  if(addFlow.plug==="serial"){
    rows=(state.serial_detected||[]).map(d=>{const row=node("div",undefined,"result"),text=node("div",undefined,"grow");
      text.append(node("strong",d.identification==="identified"?t("NexStar hand control {model}, version {version}",{model:d.identity.model_name||"",version:d.identity.hand_control_version||"?"}):[d.manufacturer,d.product].filter(Boolean).join(" ")||t("Serial adapter")));
      const add=node("button",t("Add"),"compact");add.type="button";add.disabled=!d.can_add;add.addEventListener("click",()=>{$("add-dialog").close();openSerial(null,d);});row.append(text,add);return row;});
    $("add-plug-help").textContent=rows.length?"":t("Plug the hand control into a USB port of the bridge. It appears here in a few seconds.");
  }else{
    rows=(typeof cameraRows!=="undefined"?cameraRows:[]).map(row=>{const line=node("div",undefined,"result"),text=node("div",undefined,"grow");text.append(node("strong",cameraName(row)),node("span",t(cameraState(row)),"hlp"));line.append(text);return line;});
    $("add-plug-help").textContent=cameraSettings&&!cameraSettings.serve?t("Camera sharing is off. Turn it on in Cameras."):rows.length?"":t("Plug your camera into the bridge with its USB cable. It appears here in a few seconds.");
    $("add-plug-done").hidden=!rows.length;
  }
  const html=rows.map(row=>row.outerHTML).join("")+BridgeI18n.locale;
  if($("add-plug-results").dataset.html!==html){$("add-plug-results").dataset.html=html;$("add-plug-results").replaceChildren(...rows);}
}
// --- Entry points -----------------------------------------------------------
function renderSpaces(s){
  const plan=renderWifi(s);renderDeviceLists(s);renderHome(s,plan);renderBridgeSpace(s);renderAutoSpaces(s);renderModeSegments();renderAddPlug();
  $("add-device").hidden=false;document.body.classList.add("signed-in");
}
function resetSpaces(){
  spacesSignature="";addFlow={epoch:addFlow.epoch+1,category:null,candidate:null,plug:null};autoSpacePending=false;
  for(const id of ["telescope-list","mount-list","connected-now","wifi-slots","add-results","add-plug-results","tile-telescopes-links","tile-mounts-links","tile-cameras-links"]){$(id).replaceChildren();delete $(id).dataset.html;delete $(id).dataset.signature;delete $(id).dataset.kinds;}
  for(const id of ["wifi-title","wifi-sentence","wifi-usage","tile-telescopes-count","tile-mounts-count","tile-cameras-count","tile-bridge-detail","bridge-hotspot-summary","bridge-adapters-summary","status-pill-text","rail-pill-text","nav-count-telescopes","nav-count-mounts","nav-count-cameras","add-plug-help"])$(id).textContent="";
  $("add-device-name").value="";$("add-device-password").value="";$("wifi-full").hidden=true;$("status-pill").hidden=true;$("add-device").hidden=true;$("tile-bridge-password").hidden=true;
  document.body.classList.remove("signed-in");if($("add-dialog").open)$("add-dialog").close();
}
for(const button of document.querySelectorAll("[data-add-device]"))button.addEventListener("click",()=>openAdd(button.dataset.addKind));
for(const button of $("add-dialog").querySelectorAll(".choice"))button.addEventListener("click",()=>chooseAdd(button.dataset.kind));
$("add-close").addEventListener("click",()=>$("add-dialog").close());
$("add-dialog").addEventListener("close",()=>{addFlow.epoch++;addFlow.plug=null;$("add-device-password").value="";});
$("add-search-again").addEventListener("click",()=>{wifiSnapshot=null;wifiSnapshotAt=0;addSearch(addFlow.category==="mount");});
$("add-station-open").addEventListener("click",()=>{$("add-dialog").close();openStation();});
$("add-manual").addEventListener("click",()=>{$("add-dialog").close();openEditor();});
$("add-advanced").addEventListener("click",()=>{const candidate=addFlow.candidate,name=$("add-device-name").value;$("add-dialog").close();if(candidate){chooseDetectedTelescope(candidate);if(name&&!savedObservation(candidate))$("profile-name").value=name;}});
$("add-name").addEventListener("submit",submitAdd);
$("add-plug-done").addEventListener("click",()=>{$("add-dialog").close();location.hash="#cameras";});
$("auto-telescopes").addEventListener("change",()=>toggleAutoSpace(false,$("auto-telescopes")));
$("auto-mounts").addEventListener("change",()=>toggleAutoSpace(true,$("auto-mounts")));
$("connection-mode-segments").addEventListener("click",event=>{const button=event.target.closest("button[data-mode]");if(button)switchMode(button.dataset.mode);});
$("connection-mode-segments").addEventListener("keydown",event=>{
  if(!["ArrowLeft","ArrowRight"].includes(event.key))return;event.preventDefault();
  const buttons=[...$("connection-mode-segments").querySelectorAll("button")],index=buttons.findIndex(b=>b.getAttribute("aria-checked")==="true");
  const next=buttons[(index+(event.key==="ArrowRight"?1:-1)+buttons.length)%buttons.length];next.focus();switchMode(next.dataset.mode);
});
$("password-open").addEventListener("click",()=>{if(!accessReady)return;localMessage("credentials-message","");$("password-dialog").showModal();$("current-password").focus();});
$("password-dialog").addEventListener("close",()=>{for(const id of ["current-password","new-password","confirm-password"])$(id).value="";});
for(const type of ["pointerdown","pointerup","pointercancel"])for(const id of ["telescope-list","mount-list"])$(id).addEventListener(type,event=>{
  clearTimeout(instrumentPressTimer);
  if(event.type==="pointerdown")instrumentPress=true;else instrumentPressTimer=setTimeout(()=>{instrumentPress=false;if(state&&csrf)renderDeviceLists(state);},400);// catch up with any update skipped during the press
});
// One ⋯ menu at a time, closed by a click elsewhere or Escape.
document.addEventListener("click",event=>{for(const menu of document.querySelectorAll(".more-menu[open]"))if(!menu.contains(event.target))menu.open=false;});
document.addEventListener("keydown",event=>{if(event.key!=="Escape")return;for(const menu of document.querySelectorAll(".more-menu[open]")){menu.open=false;menu.querySelector("summary").focus();}});
document.addEventListener("toggle",event=>{if(event.target.matches?.(".more-menu")&&!event.target.open&&state)renderDeviceLists(state);},true);
document.addEventListener("bridge:localechange",()=>{spacesSignature="";if(state&&csrf)renderSpaces(state);});
