-- 인스타그램 고정 문구: 댓글 DM 안내는 빼고 프로필링크로만 안내 (2026-12-15 운영자 요청)
-- 저장된 계정 설정이 예전 기본 문구(039 문구 또는 처음 문구) 그대로인 것만 새 기본 문구로 (직접 고친 문구는 그대로)
UPDATE social_accounts SET settings = json_set(settings, '$.body_block', '🔎 제품 링크는 프로필링크 {번호}번에 담아 뒀어요' || char(10) || '🛒 {계정} 프로필 위 링크를 누르면 바로 볼 수 있어요')
 WHERE platform = 'instagram' AND json_extract(settings, '$.body_block') IN (
   '💬 "{키워드}" 댓글 하나면 제품 링크가 DM으로 쏙 도착해요' || char(10) || '🔔 팔로우 먼저 해 두시면 DM이 놓치지 않고 도착해요' || char(10) || '🔎 프로필링크 {번호}번을 누르면 바로 볼 수 있어요' || char(10) || '🛒 모아보기 : {계정}',
   '📌 댓글에 "{키워드}" 남겨주시면 제품 정보 DM으로 보내드릴게요!' || char(10) || '‼️ 팔로우 후 댓글 남겨주셔야 오류 없이 도착해요' || char(10) || '📌 또는 프로필링크 {번호}에서 바로 확인 가능해요' || char(10) || '👉 바로가기 : {계정}');
UPDATE social_accounts SET settings = json_set(settings, '$.comment_block', '🔗 프로필링크 {번호}번에서 제품을 바로 볼 수 있어요')
 WHERE platform = 'instagram' AND json_extract(settings, '$.comment_block') IN (
   '💬 "{키워드}" 댓글 하나면 제품 링크가 DM으로 쏙 도착해요' || char(10) || '🔔 팔로우 먼저 해 두시면 DM이 놓치지 않고 도착해요',
   '📌 댓글에 "{키워드}" 남겨주시면 제품 정보 DM으로 보내드릴게요!' || char(10) || '‼️ 팔로우 후 댓글 남겨주셔야 오류 없이 도착해요');
-- 아직 올라가지 않은 예약·만들어 둔 본문 초안은 서버가 켜질 때 igcaption.upgradeStoredBlocks 로 바꿈 (DM 안내 줄은 빼고, 프로필링크·계정 줄은 새 문구로)
