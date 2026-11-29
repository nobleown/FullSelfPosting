-- 계정별 글쓰기 페르소나 (연령·성별·직업·말투·글 스타일). 비어 있으면 회원 기본 페르소나 사용
ALTER TABLE threads_accounts ADD COLUMN persona TEXT;
ALTER TABLE threads_accounts ADD COLUMN memo TEXT;
