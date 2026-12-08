import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
const cors={ 'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'content-type','Access-Control-Allow-Methods':'POST, OPTIONS' };
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,'Content-Type':'application/json'}});
async function hmac(key:CryptoKey,data:string){return new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(data)));}
function hex(bytes:Uint8Array){return [...bytes].map(x=>x.toString(16).padStart(2,'0')).join('');}
async function verifyInitData(raw:string,botToken:string){
 const p=new URLSearchParams(raw);const hash=p.get('hash');if(!hash)throw new Error('Telegram initData hash missing');p.delete('hash');
 const pairs=[...p.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join('\n');
 const enc=new TextEncoder();const secretKey=await crypto.subtle.importKey('raw',enc.encode('WebAppData'),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const secret=await hmac(secretKey,botToken);const key=await crypto.subtle.importKey('raw',secret,{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const expected=hex(await hmac(key,pairs));if(expected.length!==hash.length||![...expected].every((c,i)=>c===hash[i]))throw new Error('Invalid Telegram signature');
 const authDate=Number(p.get('auth_date'));if(!authDate||Date.now()/1000-authDate>86400)throw new Error('Telegram session expired');
 const userText=p.get('user');if(!userText)throw new Error('Telegram user missing');return JSON.parse(userText);
}
serve(async(req)=>{
 if(req.method==='OPTIONS')return new Response('ok',{headers:cors});if(req.method!=='POST')return json({error:'POST required'},405);
 try{
  const body=await req.json();const botToken=Deno.env.get('TELEGRAM_BOT_TOKEN')!;const url=Deno.env.get('SUPABASE_URL')!;const key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  if(!botToken||!url||!key)throw new Error('Server secrets are not configured');
  const user=await verifyInitData(String(body.initData||''),botToken);const uid=Number(user.id);if(!Number.isSafeInteger(uid))throw new Error('Invalid Telegram user');
  const db=createClient(url,key,{auth:{persistSession:false}});
  const profile={telegram_id:uid,username:user.username||null,first_name:user.first_name||'',last_name:user.last_name||null,language_code:user.language_code||null,updated_at:new Date().toISOString()};
  const ensure=async()=>{const {error}=await db.from('nft_profiles').upsert(profile,{onConflict:'telegram_id'});if(error)throw error;};
  switch(body.action){
   case 'me':{await ensure();const {data,error}=await db.from('nft_profiles').select('*').eq('telegram_id',uid).single();if(error)throw error;return json({profile:data});}
   case 'save_profile':{await ensure();const {data,error}=await db.from('nft_profiles').update({russian_confirmed:!!body.russianConfirmed,updated_at:new Date().toISOString()}).eq('telegram_id',uid).select().single();if(error)throw error;return json({profile:data});}
   case 'add_nft':{await ensure();const pr=await db.from('nft_profiles').select('russian_confirmed').eq('telegram_id',uid).single();if(pr.error)throw pr.error;if(!pr.data.russian_confirmed&&user.language_code!=='ru')throw new Error('Сначала подтверди русский язык в профиле.');const price=Number(body.priceGram);if(!body.collection||!body.model||!Number.isFinite(price)||price<=0||price>20)throw new Error('Invalid NFT fields');if(body.giftUrl&&!/^https:\/\/t\.me\/nft\//.test(body.giftUrl))throw new Error('Invalid NFT URL');const {data,error}=await db.from('nft_items').insert({telegram_id:uid,collection:String(body.collection).slice(0,100),model:String(body.model).slice(0,100),price_gram:price,gift_url:body.giftUrl||null}).select().single();if(error)throw error;return json({item:data});}
   case 'search':{
    const max=Math.min(20,Math.max(0.01,Number(body.maxPrice)||20));let q=db.from('nft_items').select('id,telegram_id,collection,model,price_gram,gift_url').eq('active',true).lte('price_gram',max).limit(100);
    if(body.collection)q=q.eq('collection',String(body.collection));if(body.model)q=q.ilike('model',`%${String(body.model).slice(0,80)}%`);
    const {data:items,error}=await q;if(error)throw error;const ids=[...new Set((items||[]).map(x=>x.telegram_id))];if(!ids.length)return json({items:[]});
    const {data:profiles,error:pe}=await db.from('nft_profiles').select('telegram_id,username,first_name,last_name,language_code').in('telegram_id',ids).eq('russian_confirmed',true);if(pe)throw pe;
    const pmap=new Map((profiles||[]).map(p=>[p.telegram_id,p]));const {data:lots,error:le}=await db.from('nft_lots').select('nft_item_id,reserved_by,expires_at').in('nft_item_id',(items||[]).map(x=>x.id));if(le)throw le;
    const lmap=new Map((lots||[]).map(l=>[l.nft_item_id,l]));const out=(items||[]).filter(x=>pmap.has(x.telegram_id)).map(x=>({...x,profile:pmap.get(x.telegram_id),lot:lmap.get(x.id)||null})).filter(x=>{const l=x.lot;const busy=l?.reserved_by&&l.expires_at&&new Date(l.expires_at)>new Date();return body.onlyFree? !busy : (!busy||l.reserved_by===uid);}).filter(x=>!x.lot?.reserved_by||x.lot.reserved_by===uid);
    return json({items:out});}
   case 'reserve':{const {data,error}=await db.rpc('reserve_nft_lot',{p_item_id:body.itemId,p_user_id:uid,p_minutes:Math.min(180,Math.max(1,Number(body.leaseMinutes)||30))});if(error)throw error;return json({reservation:data});}
   case 'release':{const {error}=await db.rpc('release_nft_lot',{p_item_id:body.itemId,p_user_id:uid});if(error)throw error;return json({ok:true});}
   case 'my_lots':{const {data:lots,error}=await db.from('nft_lots').select('id,nft_item_id,expires_at').eq('reserved_by',uid).gt('expires_at',new Date().toISOString());if(error)throw error;const ids=(lots||[]).map(l=>l.nft_item_id);if(!ids.length)return json({items:[]});const {data:items,error:ie}=await db.from('nft_items').select('id,collection,model,price_gram').in('id',ids);if(ie)throw ie;const im=new Map((items||[]).map(x=>[x.id,x]));return json({items:lots.map(l=>({...im.get(l.nft_item_id),id:l.nft_item_id,expires_at:l.expires_at})).filter(x=>x.collection)});}
   default:throw new Error('Unknown action');
  }
 }catch(e){return json({error:e?.message||'Internal error'},400);}
});
