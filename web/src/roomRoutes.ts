import { exec } from 'preact-iso/router'

export const roomRoutes = [
  ['/rooms/:room', 'room'],
  ['/rooms/:room/search/:words', 'search'],
  ['/rooms/:room/search/:words/at/:at', 'search'],
  ['/rooms/:room/at/:at', 'jump'],
  ['/rooms/:room/info', 'info'],
  ['/rooms/:room/info/members/:member', 'info-member'],
  ['/rooms/:room/members/:member', 'member'],
  ['/rooms/:room/threads/:root', 'thread'],
  ['/rooms/:room/threads/:root/at/:focus', 'thread'],
  ['/rooms/:room/events/:event', 'message'],
] as const

export type RoomRouteKind = (typeof roomRoutes)[number][1]

/** Shares the router's matcher for callers outside its routed view. */
export function matchRoomRoute(path: string) {
  for (const [pattern, kind] of roomRoutes) {
    const match = exec(path, pattern)
    if (match) return { pattern, kind, params: match.params }
  }
}
