// 이전 주소(#/work, #/stage) → 통합 흐름으로 이동
export function render({ params }) {
  location.replace(params.id ? `#/create/${params.id}` : '#/drafts');
}
