// Public projection of the lane: safe to send to every customer and kiosk.
export function toPublicState(s) {
  return {
    laneId: s.laneId, name: s.name, hostPhone: s.hostPhone, prefix: s.prefix,
    avgMins: s.avgMins, status: s.status, nextNum: s.nextNum,
    nowServing: s.nowServing ? { ticket: s.nowServing.ticket, recallCount: s.nowServing.recallCount || 0 } : null,
    waiting: s.waiting.map((w) => ({ ticket: w.ticket })),
    served: [],
    skipped: []
  };
}
