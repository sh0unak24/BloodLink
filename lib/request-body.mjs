import {InputError} from './auth.mjs';

export const MAX_JSON_BODY_BYTES=16*1024;

function cancel(reader){
 // A stalled or rejected cancellation must not delay the error response.
 try{void Promise.resolve(reader.cancel()).catch(()=>{});}catch{}
}

export async function readJsonRequest(request){
 let reader;
 try{
  reader=request.body?.getReader();
  if(!reader)throw new InputError('Invalid request body',400);
  const chunks=[];let bytes=0;
  while(true){
   const {done,value}=await reader.read();
   if(done)break;
   if(!(value instanceof Uint8Array))throw new InputError('Invalid request body',400);
   bytes+=value.byteLength;
   if(bytes>MAX_JSON_BODY_BYTES){cancel(reader);throw new InputError('Request body is too large.',413);}
   chunks.push(value);
  }
  const body=new Uint8Array(bytes);let offset=0;
  for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}
  return JSON.parse(new TextDecoder().decode(body));
 }catch(error){
  if(reader)cancel(reader);
  if(error instanceof InputError)throw error;
  throw new InputError('Invalid request body',400);
 }finally{
  if(reader)reader.releaseLock();
 }
}
