import test from 'node:test';
import assert from 'node:assert/strict';
import {buildFundamentalsResponse} from '../out/main/knowledge/fundamentals.mjs';
test('audited basics never override project scope or a different algorithm contract',()=>{
 assert.equal(buildFundamentalsResponse('两数之和',{generalKnowledge:false}),null);
 for(const q of ['两数之和用Java写','有序数组两数之和返回所有解','TCP拥塞控制为什么重要'])assert.equal(buildFundamentalsResponse(q,{generalKnowledge:true}),null);
 const answer=buildFundamentalsResponse('TCP为什么三次握手，是否亲自实现过？',{generalKnowledge:true});
 assert.equal(answer.source,'verified_fundamentals_card');assert.match(answer.text,/SYN-RECEIVED/);assert.match(answer.text,/RFC 9293/);
});
