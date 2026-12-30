(function(){
 'use strict';
 // Load before the protected game's scripts. Only a CSRF token enters memory;
 // OIDC access/ID tokens and backend session identifiers are never exposed.
 const original=window.fetch.bind(window);
 let csrf;
 async function proof(){
  if(!csrf)csrf=original('/auth/session',{credentials:'same-origin',cache:'no-store'}).then(async response=>{
   if(!response.ok)throw new Error('Sign in required');
   const value=await response.json();if(typeof value.csrfToken!=='string')throw new Error('Sign in required');return value.csrfToken;
  }).catch(error=>{csrf=null;throw error;});
  return csrf;
 }
 function signIn(){window.location.assign('/auth/login?returnTo='+encodeURIComponent(window.location.pathname+window.location.search));}
 const signOut=document.createElement('button');
 signOut.type='button';
 signOut.textContent='Sign out of BSC';
 signOut.addEventListener('click',async()=>{
  signOut.disabled=true;
  try{
   const form=document.createElement('form'), input=document.createElement('input');
   form.method='POST';form.action='/auth/logout';
   input.type='hidden';input.name='csrf';input.value=await proof();
   form.append(input);document.body.append(form);form.submit();
  }catch{signIn();}
 });
 document.body.append(signOut);
 window.fetch=async function(input,options){
  const request=new Request(input instanceof Request?input:new URL(input,window.location.href),options);
  if(new URL(request.url).origin!==window.location.origin)return original(request);
  if(!['GET','HEAD','OPTIONS'].includes(request.method)){
   try{
    const headers=new Headers(request.headers);headers.set('X-BSC-App-CSRF',await proof());
    const response=await original(new Request(request,{headers,credentials:'same-origin'}));
    if(response.status===401)signIn();return response;
   }catch(error){signIn();throw error;}
  }
  const response=await original(request);if(response.status===401)signIn();return response;
 };
})();
