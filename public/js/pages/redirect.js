// 이전 주소(#/work, #/stage) → 통합 흐름으로 이동
export function render({ params }) {
  if (location.hash === '#/threads') return location.replace('#/create'); // 인기 쇼핑 스레드 → 만들기 화면으로 통합
  location.replace(params.id ? `#/create/${params.id}` : '#/drafts');
}
