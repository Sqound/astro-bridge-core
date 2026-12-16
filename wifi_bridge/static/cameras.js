"use strict";
// Attached-camera UI. Bridge endpoint leases never transfer Alpaca ownership.
let cameraDrivers=null,cameraDriverOpener=null,cameraDriverPoll=null;
let cameraEpoch=0,cameraLoading=false,cameraRows=[],cameraRevision=null,cameraSettings=null,cameraDirty=false,cameraPending=false,cameraSignature="",cameraRelease=null,cameraProfile=null;
function resetCameras(){cameraEpoch++;cameraLoading=false;cameraRows=[];cameraRevision=null;cameraSettings=null;cameraDirty=false;cameraPending=false;cameraSignature="";cameraRelease=null;$("camera-cards").replaceChildren();$("camera-table-body").replaceChildren();for(const id of ["camera-feedback","camera-release-feedback"])localMessage(id,"");for(const id of ["camera-release-description","camera-alpaca-address"])$(id).textContent="";$("camera-release-dialog").close();$("camera-profile-dialog").close();cameraProfile=null;$("camera-profile-fields").replaceChildren();localMessage("camera-profile-feedback","");cameraDrivers=null;for(const row of $("camera-driver-list").querySelectorAll("[data-driver-row]"))row.remove();$("camera-driver-dialog").close();cameraDriverOpener=null;clearTimeout(cameraDriverPoll);cameraDriverPoll=null;$("camera-sdk").hidden=true;}
async function cameraRequest(path,method="GET",body,revision=cameraRevision){
 const epoch=cameraEpoch,auth=statusEpoch,abort=new AbortController(),timeout=setTimeout(()=>abort.abort(),1500);
 try{
  const response=await fetch('/api/cameras'+path,{method,credentials:"same-origin",cache:"no-store",signal:abort.signal,...(body?{headers:{"Content-Type":"application/json","X-CSRF-Token":csrf,"If-Match":'"'+revision+'"'},body:JSON.stringify(body)}:{})});
  const value=await response.json();if(epoch!==cameraEpoch||auth!==statusEpoch||!accessReady)throw new Error(t("Fresh authenticated status is required before changing settings."));
  if(!response.ok){if(response.status===401)showLogin();throw new Error(t(value.error?.message||value.error||"Action failed."));}return value;
 }finally{clearTimeout(timeout);}
}
async function loadCameras(){
 if(!accessReady||cameraLoading||cameraPending)return;cameraLoading=true;const epoch=cameraEpoch;
 try{const [rows,settings,drivers]=await Promise.all([cameraRequest(""),cameraRequest("/settings"),cameraRequest("/drivers").catch(()=>null)]);if(epoch!==cameraEpoch)return;cameraRows=rows;cameraSettings=settings.settings;cameraDrivers=drivers;if(!cameraDirty)cameraRevision=settings.config_revision;renderCameras();}
 catch(failure){if(epoch===cameraEpoch){cameraRows=[];cameraSignature="";renderCameras();}}
 finally{if(epoch===cameraEpoch)cameraLoading=false;}
}
function cameraState(row){
 if(row.profile?.probing)return "Detecting camera";
 if(row.profile&&!row.profile.ready)return "Profile needed";
 if(row.indi?.state==="ready")return "Ready";
 if(row.indi?.state==="unavailable")return "INDI unavailable";
 const discovery=row.discovery?.state;
 if(discovery==="driver_missing")return "Driver missing";
 if(discovery==="unsupported")return "Camera unsupported";
 if(["detected","preparing"].includes(discovery))return "Detected";
 if(row.discovery?.power_unstable)return "Unstable power";
 if(row.refused&&row.owner)return "Busy";
 if(row.owner)return "In use";
 const only24=state?.devices?.length&&state.devices.filter(d=>!d.missing).every(d=>(d.bands||[]).length===1&&String(d.bands[0])==="2.4");
 if(only24&&row.sensor&&row.sensor.width*row.sensor.height*(row.sensor.bits>8?2:1)>3*1024*1024)return "Heavy images";
 return row.alpaca?"Ready":"Detected";
}
// Before a driver opens the camera (INDI owns it, or detection only), the row name is the driver id: show the maker name.
function cameraName(row){const maker=(cameraDrivers?.drivers||[]).find(item=>item.id===row.driver);return maker&&(row.name===row.driver||/^[a-z0-9_]+$/.test(row.name))?maker.name:row.name;}
function cameraEndpoint(row){return row.alpaca?`http://${location.hostname}:${row.alpaca.port}`:null;}
function cameraOwner(owner){return [t("Alpaca ClientID {id}",{id:owner.client_id}),owner.dhcp_name,owner.address].filter(Boolean).join(" · ");}
function renderCameras(){
 $("camera-demo-controls").hidden=!state?.demo;
 if(!cameraPending)$("camera-demo-plugged").checked=cameraRows.some(row=>row.id==="demo-camera");$("camera-demo-plugged").disabled=cameraPending;
 if(cameraSettings&&!cameraDirty){$("camera-serve").checked=cameraSettings.serve;$("camera-discover").checked=cameraSettings.discover;$("camera-indi").checked=!!cameraSettings.indi;}
 for(const id of ["camera-serve","camera-discover","camera-indi"])$(id).disabled=cameraPending;
 $("camera-serve-spin").hidden=!cameraPending;
 $("camera-watching").hidden=!cameraSettings?.serve;
 renderCameraDrivers();
 const signature=JSON.stringify([cameraRows,BridgeI18n.locale,state?.devices,cameraSettings?.serve,(cameraDrivers?.drivers||[]).map(item=>item.id)]);
 if(signature===cameraSignature)return;cameraSignature=signature;
 const active=document.activeElement?.id,cards=[],rows=[];
 for(const row of cameraRows){
  const label=cameraState(row),card=node("article",undefined,"card device-card camera-card");card.id="camera-card-"+row.id;card.dataset.cameraState=label;card.dataset.cameraId=row.id;
  const sensor=row.sensor,maker=(cameraDrivers?.drivers||[]).find(item=>item.id===row.driver),title=cameraName(row);cardHead(card,"camera",title,t("Camera")+" · "+row.driver+(sensor?` · ${sensor.width} × ${sensor.height} · ${sensor.bits} ${t("bit")}`:""),[linkTag("usb")]);
  card.append(statusLine(label==="Ready"||row.indi?.state==="ready"?"ok":["Detecting camera","Detected"].includes(label)&&cameraSettings?.serve?"busy":["In use"].includes(label)?"ok":["Detected","Profile needed"].includes(label)?"off":"warn",t(row.indi?.state==="ready"?"Ready":label)));
  const copy={"Detecting camera":"Detecting camera information. Please wait.","Profile needed":"Complete the camera profile before serving it.",Detected:cameraSettings?.serve?"Preparing the camera…":"Camera serving is off.",Ready:"Served to your apps · waiting for an app","Driver missing":"This bridge has no driver for this camera.","Camera unsupported":"This camera needs supported capture settings and owner calibration before it can be served.","Unstable power":"The camera disconnected repeatedly. Check its cable and use a powered USB hub.","Busy":"Another Alpaca client was refused. One app can use the camera at a time.","Heavy images":row.defaults?.bin===2?"Large images over 2.4 GHz. Binning 2 is the initial default; apps can choose supported settings.":"Large images over 2.4 GHz may transfer slowly. This camera keeps its supported binning."};
  if(maker){
   copy["Driver missing"]="Install the {name} driver in Camera drivers below, then reconnect the camera.";
   copy["Camera unsupported"]=row.driver==="zwo_asi"?"Connect a single ASI camera and check that the driver supports its capture format and sensor size.":"Connect only one {name} camera at a time. Some models cannot be served yet.";
  }
  copy["INDI unavailable"]="INDI does not answer on this bridge. Turn off “Also serve with INDI” to serve this camera with ASCOM Alpaca.";
  if(copy[label]&&row.indi?.state!=="ready")card.append(node("p",t(copy[label],{name:maker?.name||row.driver}),["INDI unavailable","Driver missing","Camera unsupported","Unstable power","Busy","Heavy images"].includes(label)?"notice":"small"));
  // Reduced resolution (1.3.0 API): the next image is binned, said with its reason.
  if(row.resolution?.reduced){const line=node("p",t(row.resolution.reason==="radio_2_4ghz"?"Reduced resolution (bin {bin}): the bridge Wi-Fi is 2.4 GHz only. Your app can ask for full resolution.":"Reduced resolution (bin {bin}), set by your app.",{bin:row.resolution.bin}),"small");line.dataset.cameraResolution=row.resolution.reason||"";card.append(line);}
  if(row.verified_on_hardware===false){const unverified=node("p",t("Driver not verified on hardware. Tell us if it works."),"small");unverified.dataset.cameraUnverified="";card.append(unverified);}
  if(row.owner)card.append(node("p",t("Used by {owner}",{owner:cameraOwner(row.owner)})));
  if(row.refused)card.append(node("p",t("Refused: {client}",{client:cameraOwner(row.refused)}),"small"));
  if(row.owner&&row.current)card.append(node("p",t("{state} · {seconds} s · bin {bin}",{state:t(row.state),seconds:row.current.exposure_seconds,bin:row.current.bin}),"small"));
  if(row.alpaca)card.append(addressBox(t("ASCOM Alpaca camera {number}",{number:row.alpaca.device_number}),location.hostname,row.alpaca.port,"camera-copy-"+row.id));
  const indiAddress=row.indi?.state==="ready"?t("INDI at {address}",{address:location.hostname+":"+row.indi.port}):null;
  if(indiAddress)card.append(addressBox("INDI",location.hostname,row.indi.port,"camera-indi-copy-"+row.id));
  const actions=node("div",undefined,"btns");
  if(row.profile){const profile=node("button",t(row.profile.ready?"Edit profile":"Set up profile"),row.profile.ready?"ghost":"");profile.id="camera-profile-"+row.id;profile.type="button";profile.disabled=!!row.profile.probing;profile.addEventListener("click",()=>void openCameraProfile(row,profile.id));actions.append(profile);}
  if(row.owner){const release=node("button",t("Let this app use it"),"secondary");release.id="camera-release-"+row.id;release.type="button";release.addEventListener("click",()=>openCameraRelease(row,release.id));actions.append(release);}
  if(actions.children.length)card.append(actions);cards.push(card);
  const tr=node("tr");for(const value of [title,row.driver,indiAddress||(row.alpaca?t("Alpaca camera {number}",{number:row.alpaca.device_number}):t(label)),row.defaults?t("bin {bin} · gain {gain}",{bin:row.defaults.bin,gain:row.defaults.gain}):"—"])tr.append(node("td",value));rows.push(tr);
 }
 morphChildren($("camera-cards"),cards);if(state&&csrf)renderSpaces(state);$("camera-table-body").replaceChildren(...rows);$("camera-empty").hidden=!!rows.length;
 const endpoints=[...new Set(cameraRows.map(cameraEndpoint).filter(Boolean))];$("camera-alpaca-address").textContent=endpoints.join(" · ")||t("No camera endpoint on this connection.");
 if(cameraProfile){const row=cameraRows.find(row=>row.id===cameraProfile.id);if(!row||row.profile?.attachment_generation!==cameraProfile.generation){cameraProfile.stale=true;localMessage("camera-profile-feedback","Camera attachment changed. Reopen the profile to load current values.");$("camera-profile-save").disabled=true;}else if(!cameraProfile.stale&&cameraProfile.loaded){cameraProfile.probing=!!row.profile.probing;$("camera-profile-save").disabled=cameraProfile.probing||cameraPending;if(cameraProfile.probing)localMessage("camera-profile-feedback","Detecting camera information. Please wait.");else if(cameraProfile.wasProbing)localMessage("camera-profile-feedback","");cameraProfile.wasProbing=cameraProfile.probing;}}
 if(active?.startsWith("camera-release-")||active?.startsWith("camera-profile-"))$(active)?.focus({preventScroll:true});
}
const cameraProfileFields=[
 ["name","Camera name","text"],["width","Sensor width (pixels)","integer"],["height","Sensor height (pixels)","integer"],
 ["pixel_um_x","Pixel width (µm)","number"],["pixel_um_y","Pixel height (µm)","number"],["bits","Bit depth","bits"],
 ["exposure_min","Minimum exposure (seconds)","number"],["exposure_max","Maximum exposure (seconds)","number"],["bayer_pattern","Sensor color pattern","pattern"]
];
async function openCameraProfile(row,opener){
 if(cameraPending||row.profile.probing)return;
 const session={id:row.id,generation:row.profile.attachment_generation,revision:cameraRevision,opener,stale:false};cameraProfile=session;
 $("camera-profile-fields").replaceChildren();localMessage("camera-profile-feedback","");$("camera-profile-save").disabled=true;
 $("camera-profile-dialog").showModal();$("camera-profile-cancel").focus();
 try{
  const profile=await cameraRequest('/'+encodeURIComponent(row.id)+'/profile');
  if(cameraProfile!==session||session.stale)return;
  if(profile.probing||cameraRows.find(item=>item.id===session.id)?.profile?.probing){session.stale=true;throw new Error(t("Detecting camera information. Please wait. Reopen the profile when detection finishes."));}
  if(profile.attachment_generation!==session.generation)throw new Error(t("Camera attachment changed. Reopen the profile to load current values."));
  for(const [key,label,type] of cameraProfileFields){
   const wrapper=node("div"),id="camera-profile-field-"+key,caption=node("label",t(label));caption.htmlFor=id;caption.dataset.i18n=label;let input;
   if(type==="bits"||type==="pattern"){
    input=node("select");const choices=type==="bits"?[["","Choose…"],["8","8"],["16","16"]]:[["__missing__","Choose…"],["","Monochrome"],["RGGB","RGGB"],["BGGR","BGGR"],["GRBG","GRBG"],["GBRG","GBRG"]];
    for(const [value,text] of choices){const option=node("option",t(text));option.value=value;option.dataset.i18n=text;input.append(option);}
   }else{input=node("input");input.type=type==="text"?"text":"number";if(type!=="text"){input.min=type==="integer"?"1":"0.000001";input.step=type==="integer"?"1":"any";}else input.maxLength=64;}
   input.id=id;input.required=type!=="pattern";const has=Object.hasOwn(profile.values,key);input.value=has?String(profile.values[key]):(type==="pattern"?"__missing__":"");
   input.dataset.initialValue=input.value;
   if(type==="pattern"){input.setCustomValidity(input.value==="__missing__"?t("Choose a sensor color pattern."):"");input.addEventListener("change",()=>input.setCustomValidity(input.value==="__missing__"?t("Choose a sensor color pattern."):""));}
   wrapper.append(caption,input);
   if(has&&Object.hasOwn(profile.detected||{},key)&&profile.detected[key]===profile.values[key]){const detected=node("p",t("Detected value"),"small");detected.dataset.i18n="Detected value";input.addEventListener("input",()=>{detected.hidden=input.value!==input.dataset.initialValue;});input.addEventListener("change",()=>{detected.hidden=input.value!==input.dataset.initialValue;});wrapper.append(detected);}
   $("camera-profile-fields").append(wrapper);
  }
  session.loaded=true;$("camera-profile-save").disabled=false;$("camera-profile-field-"+(profile.missing?.[0]||"name"))?.focus();
 }catch(failure){if(cameraProfile===session)localMessage("camera-profile-feedback",failure.message);}
}
async function saveCameraProfile(event){
 event.preventDefault();const session=cameraProfile;if(!session||session.stale||session.probing||cameraPending)return;
 const pattern=$("camera-profile-field-bayer_pattern");pattern.setCustomValidity(pattern.value==="__missing__"?t("Choose a sensor color pattern."):"");if(!event.target.reportValidity())return;
 const values={};for(const [key,,type] of cameraProfileFields){const input=$("camera-profile-field-"+key),value=input.value;if(value!==input.dataset.initialValue)values[key]=type==="integer"||type==="number"||type==="bits"?Number(value):value;}
 if(!Object.keys(values).length){localMessage("camera-profile-feedback","No changes to save.");return;}
 if(Number($("camera-profile-field-exposure_min").value)>Number($("camera-profile-field-exposure_max").value)){localMessage("camera-profile-feedback","Minimum exposure must not exceed maximum exposure.");return;}
 cameraPending=true;$("camera-profile-save").disabled=true;for(const input of $("camera-profile-fields").querySelectorAll("input,select"))input.disabled=true;
 try{
  if(!await refresh()||!accessReady)throw new Error(t("Fresh authenticated status is required before changing settings."));
  await cameraRequest('/'+encodeURIComponent(session.id)+'/profile',"PATCH",{attachment_generation:session.generation,values},session.revision);
  if(cameraProfile===session){$("camera-profile-dialog").close();localMessage("camera-feedback","Camera profile saved.");}
 }catch(failure){if(cameraProfile===session)localMessage("camera-profile-feedback",failure.message);}
 finally{cameraPending=false;if(cameraProfile===session){$("camera-profile-save").disabled=session.stale||session.probing;for(const input of $("camera-profile-fields").querySelectorAll("input,select"))input.disabled=false;}await loadCameras();}
}
function openCameraRelease(row,opener){
 cameraRelease={id:row.id,generation:row.owner.generation,revision:cameraRevision,opener};
 $("camera-release-description").textContent=t("Release {name} used by {owner}? This can interrupt its exposure. The other app must reconnect after release.",{name:row.name,owner:cameraOwner(row.owner)});localMessage("camera-release-feedback","");$("camera-release-dialog").showModal();$("camera-release-cancel").focus();
}
async function saveCameraAction(path,method,body,revision){
 if(cameraPending)return;cameraPending=true;cameraEpoch++;cameraLoading=false;renderCameras();
 try{if(!await refresh()||!accessReady)throw new Error(t("Fresh authenticated status is required before changing settings."));await cameraRequest(path,method,body,revision);if(path==="/settings")cameraDirty=false;return true;}
 catch(failure){localMessage("camera-feedback",failure.message);localMessage("camera-release-feedback",failure.message);return false;}
 finally{cameraPending=false;await loadCameras();renderCameras();}
}
function cameraDriverDate(value){const date=new Date(value);return Number.isNaN(date.getTime())?String(value||""):date.toLocaleDateString(BridgeI18n.locale);}
// One line per manufacturer of the driver catalog for this hardware (Configuration, Cameras).
// No manufacturer file is part of the image: every line offers the same download and install.
const DRIVER_TEXT={installed:"Installed on this bridge · version {version}",deactivated:"Installed on this bridge · version {version}",
 available:"Not installed. The bridge downloads it from the manufacturer.",impossible:"Could not install: the manufacturer's file has not been checked for this bridge yet."};
function driverStateText(row){
 if(row.state==="accepted"){
  return t(row.origin==="setup"?"Installed at setup on {date} · version {version}":"Installed on {date} · version {version}",{version:row.version||"",date:cameraDriverDate(row.accepted_utc)});
 }
 return DRIVER_TEXT[row.state]?t(DRIVER_TEXT[row.state],{version:row.version||""}):"";
}
// What the first boot did with a driver ticked in Astro Bridge Setup (setup-results.json), in plain words.
const SETUP_TEXT={unknown_driver:"Astro Bridge Setup placed a driver this bridge does not know. It was not installed.",
 unknown_build:"Astro Bridge Setup placed a version this bridge does not know. It was not installed.",
 wrong_architecture:"Astro Bridge Setup placed a driver made for other hardware. It was not installed.",
 fingerprint_missing:"Astro Bridge Setup placed a driver this bridge cannot check yet. It was not installed.",
 archive_changed:"The file Astro Bridge Setup placed on the card is not the expected one. It was not installed.",
 file_changed:"The file Astro Bridge Setup placed on the card is not the expected one. It was not installed.",
 member_missing:"The file Astro Bridge Setup placed on the card is not the expected one. It was not installed.",
 archive_truncated:"The file Astro Bridge Setup placed on the card is incomplete. It was not installed.",
 licence_changed:"The licence of the driver Astro Bridge Setup placed has changed. It was not installed.",
 invalid_drop:"The camera drivers placed by Astro Bridge Setup could not be read. None was installed."};
function driverSetupText(row){
 const code=row.setup_result;if(!code||row.state==="accepted")return "";
 if(code==="installed")return t("Ticked in Astro Bridge Setup, no longer active.");
 return t(SETUP_TEXT[code]||"The driver placed by Astro Bridge Setup could not be installed.");
}
// Installation started from this page: the bridge downloads from the manufacturer, then installs.
const INSTALL_TEXT={offline:"No Internet connection on the bridge. Connect it to a Wi-Fi network with Internet in Bridge › Network, then try again. You can also write the card again with Astro Bridge Setup and tick this driver.",
 certificate:"The manufacturer's site could not be verified. The bridge's clock may be wrong: leave it connected to Internet for a few minutes, then try again.",
 redirect_refused:"The manufacturer's site did not give the expected file. Try again later.",download_failed:"The manufacturer's site did not give the expected file. Try again later.",
 download_interrupted:"The download stopped before the end. Try again.",
 file_changed:"The manufacturer's file has changed. It was not installed. An update of the bridge will accept the new file.",
 archive_changed:"The manufacturer's file has changed. It was not installed. An update of the bridge will accept the new file.",
 licence_changed:"The manufacturer's licence has changed. It was not installed. An update of the bridge will accept the new file.",
 wrong_architecture:"This driver is not made for this hardware. It was not installed."};
function driverInstallText(job){
 if(!job)return "";
 if(job.state==="downloading")return t("Downloading from the manufacturer… {percent} %",{percent:job.total?Math.floor(100*job.received/job.total):0});
 if(job.state==="installing")return t("Checking and installing…");
 if(job.state==="failed")return t(INSTALL_TEXT[job.error]||"Installation failed. Nothing was changed on the bridge.");
 return "";
}
function driverRow(row){
 const item=document.createElement("li");item.className="driver-row";item.dataset.driverRow=row.id;item.id="camera-driver-"+row.id;
 const text=node("div","","driver-text"),name=node("p","","driver-name"),strong=document.createElement("strong");strong.textContent=row.name;name.append(strong);
 if(!row.verified_on_hardware)name.append(node("span",t("not verified on hardware"),"driver-unverified"));
 const terms=document.createElement("a");terms.className="driver-terms";terms.href=row.terms_url;terms.target="_blank";terms.rel="noopener noreferrer";terms.textContent=t("Read the licence");name.append(terms);
 text.append(name,node("p",driverStateText(row),"small"));
 if(row.state==="deactivated"){const off=node("p",t("Camera driver deactivated. Cameras that use it are no longer served."),"small notice");off.id="camera-driver-deactivated-"+row.id;text.append(off);}
 const setup=driverSetupText(row);if(setup){const line=node("p",setup,"small notice");line.id="camera-driver-setup-"+row.id;text.append(line);}
 const job=row.install,running=job&&["downloading","installing"].includes(job.state);
 const progress=driverInstallText(job);if(progress&&!(job.state==="done")){const line=node("p",progress,job.state==="failed"?"small notice":"small");line.id="camera-driver-install-state-"+row.id;line.setAttribute("role","status");text.append(line);}
 const feedback=node("p","","small");feedback.id="camera-driver-feedback-"+row.id;feedback.setAttribute("role","status");text.append(feedback);
 const actions=node("div","","driver-actions");
 if(row.state==="accepted"){const off=node("button",t("Deactivate"),"secondary");off.type="button";off.id="camera-driver-withdraw-"+row.id;off.disabled=cameraPending||running;
  off.addEventListener("click",async()=>{await saveCameraAction("/drivers/"+encodeURIComponent(row.id)+"/withdraw","POST",{},cameraDrivers?.config_revision);});actions.append(off);}
 if(row.state==="deactivated"){const again=node("button",t("Reactivate"),"secondary");again.type="button";again.id="camera-driver-reactivate-"+row.id;again.disabled=cameraPending||running||(cameraDrivers?.drivers||[]).some(other=>other.install&&["downloading","installing"].includes(other.install.state));
  again.addEventListener("click",()=>openCameraDriver(row,again.id));actions.append(again);}
 if(row.state==="available"){const install=node("button",t(job?.state==="failed"?"Try again":"Install"),"secondary");install.type="button";install.id="camera-driver-install-"+row.id;
  install.disabled=cameraPending||running||(cameraDrivers?.drivers||[]).some(other=>other.install&&["downloading","installing"].includes(other.install.state));
  install.addEventListener("click",()=>openCameraDriver(row,install.id));actions.append(install);
  if(!job)text.append(node("p",t("The bridge needs Internet to download it."),"small"));}
 item.append(text,actions);return item;
}
function cameraDriverDialogText(){
 const consent=cameraDriverOpener;if(!consent)return;
 $("camera-driver-dialog-title").textContent=t("{name} camera driver",{name:consent.name});
 $("camera-driver-dialog-text").textContent=consent.reactivate?t("Version {version} is already on this bridge and nothing is downloaded. Reactivating the driver means you accept the manufacturer's licence again.",{version:consent.version}):t("Astro Bridge downloads version {version} from the manufacturer's site, checks it and installs it on this bridge.",{version:consent.version});
}
function openCameraDriver(row,opener){
 const reactivate=row.state==="deactivated";if(cameraPending||(row.state!=="available"&&!reactivate))return;
 cameraDriverOpener={id:row.id,name:row.name,version:row.version,opener,reactivate,revision:cameraDrivers?.config_revision};cameraDriverDialogText();
 $("camera-driver-dialog-internet").hidden=reactivate;$("camera-driver-accept").hidden=reactivate;$("camera-driver-reactivate-accept").hidden=!reactivate;
 $("camera-driver-dialog-unverified").hidden=!!row.verified_on_hardware;$("camera-driver-dialog-terms").href=row.terms_url;
 localMessage("camera-driver-dialog-feedback","");$("camera-driver-accept").disabled=false;$("camera-driver-reactivate-accept").disabled=false;$("camera-driver-dialog").showModal();$("camera-driver-later").focus();
}
async function acceptCameraDriver(){
 const consent=cameraDriverOpener;if(!consent||cameraPending)return;const button=$(consent.reactivate?"camera-driver-reactivate-accept":"camera-driver-accept");button.disabled=true;
 const ok=await saveCameraAction("/drivers/"+encodeURIComponent(consent.id)+(consent.reactivate?"/reactivate":"/install"),"POST",{version:consent.version,accept_terms:true},consent.revision);
 if(ok)$("camera-driver-dialog").close();
 else{localMessage("camera-driver-dialog-feedback",$("camera-feedback").textContent);button.disabled=false;}
}
function pollCameraDrivers(){
 clearTimeout(cameraDriverPoll);cameraDriverPoll=null;
 const running=(cameraDrivers?.drivers||[]).some(row=>row.install&&["downloading","installing"].includes(row.install.state));
 if(running&&accessReady)cameraDriverPoll=setTimeout(()=>{cameraDriverPoll=null;void loadCameras();},1000);
}
function renderDriversSetup(){
 const box=$("camera-drivers-setup"),drivers=cameraDrivers,lines=[];
 for(const [id,code] of Object.entries(drivers?.setup_other||{})){
  if(code==="installed"||code==="clear_failed")continue;
  lines.push(id==="*"?t(SETUP_TEXT[code]||"The driver placed by Astro Bridge Setup could not be installed."):id+" · "+t(SETUP_TEXT[code]||"The driver placed by Astro Bridge Setup could not be installed."));
 }
 box.replaceChildren(...lines.map(line=>node("p",line)));box.hidden=!lines.length||drivers?.supported===false;
}
function renderCameraDrivers(){
 const drivers=cameraDrivers,section=$("camera-sdk"),list=$("camera-driver-list"),rows=drivers?.drivers||[];
 section.hidden=!drivers;
 $("camera-drivers-unsupported").hidden=!drivers||drivers.supported!==false;
 list.hidden=drivers?.supported===false;$("camera-drivers-note").hidden=drivers?.supported===false||!rows.some(row=>!row.verified_on_hardware);
 renderDriversSetup();pollCameraDrivers();
 const signature=JSON.stringify([rows,BridgeI18n.locale,cameraPending]);
 if(list.dataset.signature===signature)return;list.dataset.signature=signature;
 for(const row of list.querySelectorAll("[data-driver-row]"))row.remove();
 for(const row of rows)list.append(driverRow(row));
}
function setupCameras(){
 $("camera-driver-later").addEventListener("click",()=>$("camera-driver-dialog").close());
 $("camera-driver-accept").addEventListener("click",()=>void acceptCameraDriver());
 $("camera-driver-reactivate-accept").addEventListener("click",()=>void acceptCameraDriver());
 $("camera-driver-dialog").addEventListener("close",()=>{const previous=cameraDriverOpener;cameraDriverOpener=null;if(previous)($(previous.opener)||$("camera-driver-"+previous.id))?.focus();});
 // Each switch applies as soon as it is touched.
 for(const id of ["camera-serve","camera-discover","camera-indi"])$(id).addEventListener("change",()=>{if(cameraPending)return;cameraDirty=true;$("camera-form").requestSubmit();});
 $("camera-form").addEventListener("submit",async event=>{event.preventDefault();localMessage("camera-feedback","");if(await saveCameraAction("/settings","PATCH",{serve:$("camera-serve").checked,discover:$("camera-discover").checked,indi:$("camera-indi").checked},cameraRevision)){cameraDirty=false;renderCameras();localMessage("camera-feedback","Camera settings saved.");}else{cameraDirty=false;renderCameras();}});
 $("camera-demo-plugged").addEventListener("change",()=>void saveCameraAction("/demo","POST",{plugged:$("camera-demo-plugged").checked},cameraRevision));
 $("camera-profile-form").addEventListener("submit",saveCameraProfile);
 $("camera-profile-cancel").addEventListener("click",()=>$("camera-profile-dialog").close());
 $("camera-profile-dialog").addEventListener("close",()=>{const previous=cameraProfile;cameraProfile=null;if(previous)($(previous.opener)||$("camera-settings-"+previous.id))?.focus();});
 $("camera-release-cancel").addEventListener("click",()=>$("camera-release-dialog").close());
 $("camera-release-dialog").addEventListener("close",()=>{if(cameraRelease)($(cameraRelease.opener)||$("camera-settings-"+cameraRelease.id))?.focus();cameraRelease=null;});
 $("camera-release-confirm").addEventListener("click",async()=>{const consent=cameraRelease;if(!consent||cameraPending)return;$("camera-release-confirm").disabled=true;const ok=await saveCameraAction('/'+encodeURIComponent(consent.id)+'/release-owner',"POST",{confirm_release:true,owner_generation:consent.generation},consent.revision);$("camera-release-confirm").disabled=false;if(ok)$("camera-release-dialog").close();});
 document.addEventListener("bridge:localechange",()=>{BridgeI18n.translate($("camera-profile-fields"));cameraDriverDialogText();const pattern=$("camera-profile-field-bayer_pattern");if(pattern)pattern.setCustomValidity(pattern.value==="__missing__"?t("Choose a sensor color pattern."):"");cameraSignature="";renderCameras();});
}
