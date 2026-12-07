# Architecture Decision Records

ADRs record decisions that constrain production architecture. `PLAN.md` remains
the roadmap and gate source; an ADR provides the rationale and evidence for one
decision. Proposed ADRs are not authority to deploy their option.

## Status meanings

- **Proposed:** under review; linked decision remains open.
- **Accepted:** approved and currently binding for its stated scope.
- **Rejected:** considered but not selected.
- **Superseded:** replaced by another ADR linked in its supersession section.

## Index

- [ADR-0001: Decision record process](0001-decision-record-process.md)
- [ADR-0002: Current voice and model runtime](0002-current-voice-and-model-runtime.md)
- [ADR-0003: Recruiter authentication provider](0003-recruiter-authentication-provider.md)
- [ADR-0004: Durable post-session job queue](0004-durable-post-session-job-queue.md)
- [ADR-0005: Launch tenancy model](0005-launch-tenancy-model.md)
- [ADR-0006: Recording capture and storage](0006-recording-capture-and-storage.md)
- [ADR-0007: Production deployment and region](0007-production-deployment-and-region.md)
- [ADR-0008: Recruiter authentication transport](0008-recruiter-auth-transport.md)
- [ADR-0009: Governance field protection](0009-governance-field-protection.md)
- [ADR-0010: Managed-hosting topology for the voice-agent pilot](0010-hosting-topology.md)
- [ADR-0011: Recruiter single-factor authentication with server-side allowlist authorization](0011-recruiter-single-factor-allowlist-auth.md)
- [ADR-0012: Ashby runtime execution topology](0012-ashby-runtime-execution-topology.md)
- [ADR-0013: Phone screening runtime](0013-phone-screening-runtime.md)
- [ADR-0014: Candidate WebRTC readiness and audio-first invite UI](0014-candidate-webrtc-readiness-and-ui.md)
- [ADR-0015: R1 interview lane (Sales Program Advisor role-play)](0015-r1-interview-lane-sales-program-advisor-role-play.md)
- [ADR-0016: R1 camera video recording (in-worker A/V to Cloudflare R2)](0016-r1-camera-video-recording-in-worker-av-to-cloudflare-r2.md)
- [ADR-0017: Self-hosted LiveKit SFU on Fly (sin) for R1 rooms; phone stays on LiveKit Cloud](0017-self-hosted-livekit-sfu-on-fly-sin-for-r1-rooms.md)
- [ADR-0018: Ashby "phone parsing" intake for applicants without a resume](0018-ashby-phone-parsing-intake.md)
- [ADR-0019: One consent checkbox on the R1 public booking pages](0019-r1-public-booking-one-consent-checkbox.md)

Create new records from [the template](template.md). Never rewrite an accepted
decision's outcome; supersede it with a new ADR so the history remains legible.
