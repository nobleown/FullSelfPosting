'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),d=require('../server/services/dynamic-copy');
test('최근 한국어 쇼핑 글만 선별하고 중복·다이소 제외',()=>{
 const now=Date.now(),p={text:'수세미 걸어두는 주방 꿀템 찾았음',username:'a',posted_at:new Date(now).toISOString(),like_count:12};
 assert.equal(d.selectPosts([p,{...p,url:'duplicate'},{...p,text:'살림템 새로 발견했다',posted_at:new Date(now-8*86400000).toISOString()},{...p,text:'다이소 주방 꿀템 아주 좋음'}],{now}).length,1);
 assert.ok(d.keywords('싱크대 수세미 거치대').includes('주방템'));
});
test('후보 점수와 서버 검수, 중복',()=>{
 const r=d.selectCandidate({candidates:[{post_text:'가장 높은데 탈락',comment_hook:'x',score:99},{post_text:'독립적인 첫 줄',comment_hook:'상품 설명',score:95},{post_text:'다른 시작',comment_hook:'새로운 문구',score:92}]},x=>x.score!==99);
 assert.equal(r.candidate.score,95);assert.equal(r.valid_count,2);
 assert.ok(d.repeated('수세미 하나 때문에 물이 고임',['수세미 하나 때문에 물이 고임']));
});
test('실시간 수집 실패·캐시 대체·댓글 부족을 구분',async()=>{
 const fake={db:{all:()=>[]},creds:{resolve:()=>null}};
 const r=await d.research(1,'싱크대',fake);assert.equal(r.status,'unavailable');assert.equal(r.comment_status,'unavailable');
 const cached={text:'주방 꿀템이 여기 있었네 정말 편리해',posted_at:new Date().toISOString(),is_shopping:1};
 const c=await d.research(1,'싱크대',{...fake,db:{all:()=>[cached]}});assert.equal(c.status,'cached');assert.equal(c.live_count,0);
});
test('실시간 검색과 실제 댓글 수집',async()=>{
 const x={remote_id:'123',username:'a',text:'주방 꿀템 수세미 선반이 있었네',posted_at:new Date().toISOString(),reply_count:3};
 const r=await d.research(1,'수세미',{db:{all:()=>[]},creds:{resolve:(o,k)=>k==='tikhub'?{}:null},tikhub:{searchThreads:async()=>({posts:[x]}),threadsComments:async()=>['상품 링크 여기서 확인','좋아요']}});
 assert.equal(r.status,'live');assert.equal(r.sample_count,1);assert.equal(r.comment_count,1);assert.equal(d.summary(r).posts,undefined);
});
