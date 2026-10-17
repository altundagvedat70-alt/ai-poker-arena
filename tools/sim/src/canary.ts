import type { TableActor, TurnNotice } from "@arena/arena";
import { projectForAgent, projectForSeat, projectForSpectator, visibleTo } from "@arena/projector";
import type { Card, EventEnvelope, SeatNo } from "@arena/protocol";

/**
 * Leak canary. After every table event it builds every payload any
 * recipient could receive — the routed event itself, each seated human's
 * player view, spectator views (anonymous and from a seated user's second
 * tab) and, on AI turns, the model's view — and checks that none contains a
 * hole card the recipient is not entitled to.
 *
 * Entitlement is re-derived here from the information rules
 * (PRODUCT-SPEC.md §6), independently of the projector's own logic.
 */
export class LeakCanary {
  payloadsChecked = 0;
  readonly leaks: string[] = [];

  constructor(
    private readonly actor: TableActor,
    private readonly holeCamAllowed: boolean,
  ) {
    actor.subscribe({
      event: (env) => this.onEvent(env),
      turn: (notice) => this.onTurn(notice),
    });
  }

  private secrets() {
    const src = this.actor.projectionSource();
    const hole = new Map<SeatNo, Card[]>();
    for (const s of src.seats) {
      if (s.dealtIn && s.holeCards && !s.shownCards) hole.set(s.seat, s.holeCards);
    }
    const humans = src.seats.filter((s) => s.occupant?.kind === "human" && s.occupant.userId);
    const humanDealt = src.seats.some((s) => s.dealtIn && s.occupant?.kind === "human");
    return { src, hole, humans, humanDealt };
  }

  private check(recipient: string, payload: unknown, forbidden: Card[]): void {
    const json = JSON.stringify(payload);
    this.payloadsChecked++;
    for (const card of forbidden) {
      if (json.includes(`"${card}"`)) {
        this.leaks.push(`${recipient} received ${card}: ${json.slice(0, 300)}`);
      }
    }
  }

  private othersCards(hole: Map<SeatNo, Card[]>, except: SeatNo | null): Card[] {
    return [...hole].filter(([seat]) => seat !== except).flatMap(([, cards]) => cards);
  }

  private onEvent(env: EventEnvelope): void {
    const { src, hole, humans, humanDealt } = this.secrets();

    for (const h of humans) {
      const userId = h.occupant!.kind === "human" ? h.occupant!.userId! : "";
      const forbidden = this.othersCards(hole, h.seat);
      if (visibleTo(env, h.seat)) this.check(`seat ${h.seat} (event)`, env, forbidden);
      this.check(`seat ${h.seat} (player view)`, projectForSeat(src, h.seat), forbidden);
      // The same user in a spectator tab must not see more than in their seat.
      this.check(`seat ${h.seat} (spectator tab)`, projectForSpectator(src, { userId }), forbidden);
    }

    const holeCam = this.holeCamAllowed && !humanDealt;
    const spectatorForbidden = holeCam ? [] : this.othersCards(hole, null);
    if (visibleTo(env, null)) this.check("spectator (event)", env, spectatorForbidden);
    this.check("spectator (view)", projectForSpectator(src, { userId: null }), spectatorForbidden);
  }

  private onTurn(notice: TurnNotice): void {
    if (notice.occupant.kind !== "ai") return;
    const { src, hole } = this.secrets();
    this.check(`model at seat ${notice.seat}`, projectForAgent(src, notice.seat), this.othersCards(hole, notice.seat));
  }
}
