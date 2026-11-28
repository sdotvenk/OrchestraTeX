export function shouldFocusSearch(lastHandled: number, request: number): boolean {
  return request > lastHandled;
}
