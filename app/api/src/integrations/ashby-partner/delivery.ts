/**
 * ashby-partner/delivery.ts — the port that would get the join link to the candidate.
 *
 * NOT BUILT IN PART A (owner ruling M7). The product has no email provider, and
 * the custom integration deliberately never sends an invite token to Ashby. How
 * the link reaches the candidate is an open owner decision (design §2.4, §7). So
 * the start hands the join URL to this port and the default does NOTHING.
 *
 * The URL carries the join token (a bearer secret for the candidate's interview).
 * An implementation must never log it, store it, audit it, return it to Ashby or
 * put it in an error. The caller never awaits a failure into the response: a
 * delivery error is swallowed and logged as a closed code only.
 */

export interface PartnerInviteDeliveryInput {
  connectionId: string;
  assessmentId: string;
  /** Secret: the candidate's join link. Never log, store or return it. */
  joinUrl: string;
}

export interface PartnerInviteDelivery {
  deliver(input: PartnerInviteDeliveryInput): Promise<void>;
}

/** The default: delivers nothing. */
export const noopPartnerInviteDelivery: PartnerInviteDelivery = {
  async deliver(): Promise<void> {
    /* part A: no delivery channel exists yet */
  },
};
