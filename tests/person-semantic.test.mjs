import test from 'node:test';
 import assert from 'node:assert/strict';
 import {personQuestion,relativeWinner} from '../shared/recall-index.mjs';
 
 test('Only a resolved individual with an active attribute question gets semantic focus',()=>{
   const uid='10001';
   const base={focus:new Set([uid]), people:new Map([[uid, {name:'新名'}]]),
     targets:new Set([uid]), intent:{active:true, text:'常去哪里？'}};
   assert.deepEqual(personQuestion(base,'别名常去哪里？'),{focusIds:[uid],semanticQuery:'常去哪里？'});
   for(const patch of [{focus:[]},{focus:[uid,'10002']},{people:new Map()},{targets:new Set()},
     {avoid:new Set([uid])},{intent:{active:false,text:'abc'}},{intent:{active:true,intro:true,text:'abc'}}]){
     assert.equal(personQuestion({...base,...patch},'abc'),null);
   }
 });
 test('Relative selection requires enough finite evidence and an isolated lead',()=>{
   assert.ok(relativeWinner([.2,.24,.48,.19]));
   for(const scores of [[.2,.24,.48],[.2,.24,.48,.47],[.2,.24,.48,.48],
     [.05,.09,.29,.11],[.2,.24,.48,NaN],[0,.4,.51,.4]]){
     assert.equal(relativeWinner(scores),false);
   }
 });
 