import test from 'node:test';
import assert from 'node:assert/strict';
import {imagePlacement,createBoardPeer} from '../preview/board-presence.mjs';

test('pin-local coordinates survive cover cropping, resizing and contain letterboxing',()=>{
  const original=imagePlacement({left:20,top:10,width:100,height:100},200,100,'cover');
  assert.deepEqual(original,{left:-30,top:10,width:200,height:100});
  assert.deepEqual(imagePlacement({left:20,top:10,width:100,height:100},200,100,'contain'),
    {left:20,top:35,width:100,height:50});
  const x=(70-original.left)/original.width;
  const other=imagePlacement({left:5,top:0,width:200,height:80},200,100,'contain');
  assert.equal(other.left+x*other.width,105);
});

test('late motion cannot repaint a cleared cursor and an idle peer expires after 6 seconds',t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  let dispatch,active;
  const frames=[];
  const presence={subscribe(fn){dispatch=fn;return()=>{};},join(){},signal(){}};
  class Peer {
    constructor(){active=this;}
    close(){}
  }
  const peer=createBoardPeer({presence,RTCPeerConnection:Peer,onSample:s=>frames.push(s)});
  peer.scope('kitchen','You');dispatch({type:'presence-self',room:'kitchen',id:'z'});
  dispatch({type:'presence-peer',room:'kitchen',peer:'b',name:'Other'});
  const channels={};
  for(const label of ['board-state','board-motion']){
    const c={label,readyState:'open',send(){}};
    active.ondatachannel({channel:c});channels[label]=c;
  }
  const sample={action:'point',pinId:'faucet',point:[0.25,0.5]};
  const receive=(channel,seq,value,room='kitchen')=>channels[channel].onmessage({data:JSON.stringify({room,peer:'b',seq,sample:value})});
  receive('board-motion',5,sample);receive('board-state',6,null);receive('board-motion',4,sample);
  assert.equal(frames.at(-1),null);
  receive('board-motion',7,sample);receive('board-motion',6,{...sample,pinId:'wrong'});receive('board-motion',8,sample,'bathroom');
  assert.equal(frames.at(-1).pinId,'faucet');t.mock.timers.tick(6000);assert.equal(frames.at(-1),null);
  peer.dispose();
});
