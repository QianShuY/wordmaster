'use strict';
// Local installer/launcher control. Never expose shutdown through the web API.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {createHash,randomBytes,timingSafeEqual}=require('node:crypto');
function identity(root,database){
 const normal=p=>path.resolve(p).replaceAll('\\','/').toLowerCase();
 return createHash('sha256').update(normal(root)+'\n'+normal(database)).digest('hex');
}
function locations(root,database){
 const key=identity(root,database);
 return {key,record:path.join(path.dirname(database),'desktop-service-'+key+'.json'),
  pipe:process.platform==='win32'?'\\\\.\\pipe\\moci-'+key:path.join(os.tmpdir(),'moci-'+key+'.sock')};
}
async function cleanStaleSocket(pipePath){
 if(process.platform==='win32'||!fs.existsSync(pipePath))return;
 const live=await new Promise(resolve=>{
  const socket=net.connect(pipePath);
  socket.setTimeout(1000,()=>{socket.destroy();resolve(true);});
  socket.once('connect',()=>{socket.destroy();resolve(true);});
  socket.once('error',error=>resolve(error.code!=='ECONNREFUSED'&&error.code!=='ENOENT'));
 });
 if(!live){try{fs.unlinkSync(pipePath);}catch{}}
}
async function serve({root,database,onStop}){
 const info=locations(root,database),token=randomBytes(32).toString('hex');let stopping=false;
 await cleanStaleSocket(info.pipe);
 const server=net.createServer(socket=>{
  socket.setTimeout(2000,()=>socket.destroy());let text='';
  socket.on('error',()=>{});
  socket.on('data',data=>{
   text+=data;if(text.length>1024){socket.destroy();return;}if(!text.includes('\n'))return;
   let request;try{request=JSON.parse(text.trim());}catch{socket.destroy();return;}
   const supplied=Buffer.from(String(request.token||''));
   if(request.action!=='stop'||supplied.length!==token.length||!timingSafeEqual(supplied,Buffer.from(token))){socket.end('denied\n');return;}
   if(stopping){socket.end('stopping\n');return;}stopping=true;
   socket.end('stopping\n',()=>{Promise.resolve().then(onStop).catch(error=>{console.error('[desktop-control]',error.message);process.exitCode=1;});});
  });
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(info.pipe,resolve);});
 const record={key:info.key,token,pid:process.pid};
 fs.writeFileSync(info.record,JSON.stringify(record),{mode:0o600});
 function dispose(){
  try{if(JSON.parse(fs.readFileSync(info.record,'utf8')).token===token)fs.unlinkSync(info.record);}catch{}
  server.close();
  if(process.platform!=='win32'){try{fs.unlinkSync(info.pipe);}catch{}}
 }
 return {dispose,record:info.record};
}
async function stop({root,database}){
 const info=locations(root,database);let record;
 try{record=JSON.parse(fs.readFileSync(info.record,'utf8'));}catch(error){if(error.code==='ENOENT')return {stopped:false};throw error;}
 if(record.key!==info.key||!/^[a-f0-9]{64}$/.test(record.token)||!Number.isSafeInteger(record.pid)||record.pid<1)throw Error('Invalid local service identity');
 const answer=await new Promise((resolve,reject)=>{
  const socket=net.connect(info.pipe);let text='';
  socket.setTimeout(15000,()=>socket.destroy(Error('Service shutdown timed out')));
  socket.once('error',error=>{if(['ENOENT','ECONNREFUSED'].includes(error.code))resolve('absent');else reject(error);});
  socket.once('connect',()=>socket.write(JSON.stringify({action:'stop',token:record.token})+'\n'));
  socket.on('data',data=>{text+=data;});socket.once('end',()=>resolve(text.trim()));
 });
 if(answer==='absent')return {stopped:false};
 if(answer!=='stopping')throw Error('Local service rejected shutdown');
 for(let i=0;i<150;i++){
  try{if(JSON.parse(fs.readFileSync(info.record,'utf8')).token!==record.token)return {stopped:true};}
  catch(error){if(error.code==='ENOENT')return {stopped:true};throw error;}
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 throw Error('Local service did not finish saving');
}
module.exports={identity,locations,serve,stop};
if(require.main===module){
 const root=path.resolve(process.argv[3]||path.join(__dirname,'..'));
 const database=path.resolve(process.env.WORDMASTER_DB_PATH||path.join(root,'data/wordmaster.db'));
 if(process.argv[2]!=='--stop')process.exitCode=2;
 else stop({root,database}).then(result=>console.log(JSON.stringify(result))).catch(error=>{console.error(error.message);process.exitCode=1;});
}
