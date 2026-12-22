import {mountDesignRequests} from '../preview/design-requests.mjs';

const {projectId,owner,signedIn,signIn}=document.body.dataset;
const host=document.getElementById('design-requests');
const endpoint='/design-requests?'+new URLSearchParams({projectId});

async function call(name,args) {
  const response=await fetch(endpoint,{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name,args}),
  });
  const result=await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error),{code:result.code,details:result.details});
  return result;
}

mountDesignRequests({host,call,projectId,signedIn:signedIn==='true',owner:owner==='true',signInUrl:signIn});
