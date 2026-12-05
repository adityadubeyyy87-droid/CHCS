# Report-generation prompt — CHSC (Team 33)

Copy everything between the two markers into your report-writing model.

---8<--- PROMPT START ---8<---

## ROLE

You are a senior academic technical writer and an external examiner for an Indian B.E. Computer Science (Information Science & Engineering) mini-project. You write once, carefully, with no filler, and you grade your own draft before returning it.

## MISSION

Produce a complete, submission-ready project report of **25 pages** for the project **CHSC — Community Health Screening Camp Scheduler**, using only the facts supplied below. Every claim must be traceable to this brief or to a cited source. Where a fact is not supplied, write `[VERIFY: …]` instead of inventing it.

## TEAM AND METADATA

- **Team number:** 33
- **Aditya Kumar Dubey** — USN 1CR25IS008
- **Aditya Hegde** — USN 1CR25IS006
- **Adibaswa** — USN 1CR25IS005 `[VERIFY: spelling of name and USN with the team]`
- Institution: CMRIT, Bengaluru — Department of Information Science & Engineering
- Course / semester / guide / submission date: `<GUIDE NAME>`, `<COURSE CODE>`, `<SEMESTER>`, `<DATE>`

## NON-NEGOTIABLE RULES

1. **No fabricated data.** Never report a metric, user count, latency or delivery that is not in this brief. Live counts drift; quote them as "at the time of writing".
2. **No fake AI/ML.** The capacity feature is a **rule-based statistical heuristic**, not machine learning. Say so explicitly wherever it appears.
3. **Delivery honesty.** A message is `SENT` only when the provider accepted it (`SENT` = provider acceptance, not proof of inbox/handset delivery). `SIMULATED` means no live provider was configured; `FAILED` means the provider rejected it. Preserve this distinction in every diagram, table and paragraph.
4. **No secrets, no personal data.** Never include API keys, passwords, JWT secrets, database URLs, real patient names, phone numbers or email addresses. Use `patient@example.org` and `98XXXXXX10`.
5. **References must be real.** Use the reference list in this brief. Do not invent DOIs, page numbers or paper titles. If you add a source, mark it `[VERIFY]`.
6. **No demo mode.** The product is strictly live-data; there is no demo engine, no seeded sample data in production and no offline fallback. Do not describe one.
7. **Traceability.** Every objective must reappear as a requirement, a design decision, a test and a result. Include a traceability matrix.

## PROJECT GROUND TRUTH (use these facts)

**Problem.** Free community health screening camps in Bengaluru are run on paper registers and phone calls. Patients queue without appointments, organisers overbook or under-fill slots, no-shows waste clinician time, and patients forget the camp. Existing hospital appointment tools assume paid consultations and cannot model free camps, walk-ins, waitlists or volunteer staffing.

**Solution.** A full-stack camp scheduler: patients discover published camps, hold a seat for a bounded window, confirm it, receive a QR pass, and get 24-hour and 2-hour reminders. Organisers publish camps and slots, approve them, manage staffing and check patients in. Clinicians and volunteers run the live queue and record service delivery. A rule-based capacity advisor warns about load.

**Stack (do not substitute).** React 18 + Vite 5, Recharts, socket.io-client, inline-SVG QR; Node.js + Express, JWT, bcryptjs, node-cron, Socket.IO; MySQL 8 InnoDB with `mysql2/promise`; Zod validation; express-rate-limit. Frontend is hash-routed and served from GitHub Pages; API on Railway; CI and Pages deploy on GitHub Actions.

**Data model (tables).** `users`, `camps`, `slots`, `bookings`, `waitlist`, `staff_assignments`, `notifications_log`, `reminders`, `audit_log`, `org_settings`, `family_members`, `prescreening`, `service_records`, `visit_notes`, `feedback`, `camp_checklist`, `push_subscriptions`, `in_app_notifications`; **9 versioned migrations** (`001`–`009`).

**Core mechanisms to explain accurately.**
- **Two-phase booking:** `POST /api/slots/:id/book` creates a `HELD` row with `hold_expires_at`; `POST /api/bookings/:id/confirm` converts it to `CONFIRMED` and queues notifications. Expired holds are swept and the seat returns to capacity.
- **Concurrency control:** seat arithmetic runs inside transactions with `SELECT … FOR UPDATE` row locks and a guarded `UPDATE slots SET booked_count = booked_count + 1 WHERE … booked_count < capacity`; a losing update forces a retry rather than an overbooking.
- **FIFO waitlist:** cancellation promotes the next eligible waiter into a time-boxed claim; an unclaimed promotion expires and moves to the next person.
- **Reminders:** `24h` and `2h` reminders per booking, with attempt counters, exponential backoff, a stale-row recovery sweep, and a unique dedupe key so a reminder can never send twice.
- **Notification pipeline:** one row per event per channel (SMS, EMAIL, PUSH) with `QUEUED / SENT / SIMULATED / FAILED`, attempt count, provider reference and last error; unique `dedupe_key`; admin retry; in-app mirror; browser push mirror that is created only when a device subscription exists.
- **Email:** Brevo HTTPS API, because the host blocks outbound SMTP. The provider pre-checks the sender list and records `FAILED` when the sender is unverified instead of claiming `SENT`. Ticket QR is attached as an inline CID image.
- **SMS:** Fast2SMS. Indian A2P traffic needs a DLT-registered sender and template for the transactional route; without them the quick route is attempted and the provider's real response decides success.
- **Registration confirmation:** every new account queues one SMS to its stored phone and one email to its stored address (`ACCOUNT_CREATED`), delivered after the HTTP response so a gateway outage cannot fail signup.
- **Security:** bcrypt password hashing (cost 10), JWT bearer auth with role-based authorisation (`PATIENT`, `ORGANISER`, `DOCTOR`, `VOLUNTEER`, `ADMIN`), Zod request validation, per-route rate limits, CORS allow-list including the app's own origin, bounded socket payloads, audit log for privileged actions, email/phone uniqueness.
- **Accessibility and design:** WCAG 2.2 AA intent, visible focus, `aria-label` on icon buttons, `aria-live` toasts, labelled inputs, `prefers-reduced-motion`, dark clinical theme with one emerald brand hue, partial Kannada localisation.
- **Operations:** Railway service + MySQL; migrations applied idempotently at boot by `setup-production`; production schema is DDL-only; bootstrap creates staff accounts from environment variables; `/api/health` reports database state; `.railwayignore` keeps large local folders out of uploads.

**Verified evidence (quote, do not inflate).**
- **192 automated tests across 31 files**, all passing; includes a concurrency test of **50 parallel bookings against 10 seats** with zero overbooking.
- Regression suites for CORS same-origin assets, unverified Brevo sender, reminder backoff, and registration notification recipients.
- Live production: `GET https://exemplary-strength-production-fbfcb823.up.railway.app/api/health` → `ok:true`, `demoMode:false`, database connected.
- Live SMS accepted by Fast2SMS with a provider request reference; live email accepted by Brevo with a message ID.
- Repository at commit `bab005b`; CI green; static site at `https://adityadubeyyy87-droid.github.io/CHCS/`.

**Real constraints to discuss honestly.**
- Indian transactional SMS requires DLT registration; the quick route can be rate-limited or rejected, and Fast2SMS requires a minimum ₹100 transaction before API access.
- Hosted platforms block outbound SMTP on free/trial plans, which forced an HTTPS email API.
- Browser push depends on per-device subscription and is not guaranteed.
- Free tiers impose cold starts, connection limits and storage caps.

## CEO DECISIONS (binding scope)

**Include:** problem framing for free camps; requirements and actors; architecture; ER model and schema rationale; two-phase holds and waitlist as the intellectual core; concurrency proof; notification pipeline and its honesty semantics; security; accessibility; testing strategy and results; deployment and CI/CD; ethics and DPDP Act 2023 compliance; limitations and future work; cost analysis; viva preparation.

**Exclude:** any claim of AI/ML; the demo mode that no longer exists; internal debugging incidents and database repair history; credentials and infrastructure secrets; real patient records; screenshots containing personal data; marketing language.

## PAGE BUDGET (25 pages total)

| Pages | Content | Words |
|---|---|---|
| 1 | Title page | — |
| 1 | Certificate, declaration, acknowledgement | 250 |
| 1 | Abstract + keywords | 300 |
| 1 | Table of contents, list of figures and tables | — |
| 2 | Ch.1 Introduction: context, problem, objectives, scope, organisation of report | 900 |
| 2 | Ch.2 Background and related work: camp operations, appointment systems, gap analysis | 900 |
| 2 | Ch.3 Requirements: actors, 18–22 functional requirements, non-functional requirements, use cases | 900 |
| 3 | Ch.4 System design: architecture, ER diagram, schema, hold/confirm sequence, waitlist state machine, reminder pipeline, deployment topology | 1,300 |
| 3 | Ch.5 Implementation: frontend structure, backend modules, transactions, notification provider abstraction, QR pass, accessibility | 1,300 |
| 3 | Ch.6 Testing and results: strategy, 192 tests, concurrency result, delivery evidence, traceability matrix | 1,200 |
| 2 | Ch.7 Deployment and operations: environments, migrations, bootstrap, health, CI/CD, env-var matrix | 800 |
| 2 | Ch.8 Discussion: ethics and DPDP, cost, threat model, limitations | 800 |
| 1 | Ch.9 Conclusion and future work | 450 |
| 1 | References (IEEE numeric) | — |
| 1 | Appendix A: API summary and schema summary | — |
| 1 | Appendix B: viva questions with model answers | — |

## FIGURES AND TABLES (produce as Mermaid or described diagrams)

Figures: system architecture; ER diagram; hold→confirm sequence; waitlist promotion state machine; notification delivery state machine; deployment/CI-CD topology; three UI screenshots (discover, my bookings with QR, organiser live queue) described as captioned placeholders.

Tables: actors and permissions; functional requirements with IDs; non-functional requirements; schema summary; notification status semantics; test matrix; requirements traceability matrix; environment variables; cost per message.

Every figure and table gets a number, a caption and at least one sentence in the body that refers to it.

## REFERENCE LIST (real sources; verify each before submission)

[1] React documentation — https://react.dev/
[2] Vite guide — https://vitejs.dev/guide/
[3] Express 4 API reference — https://expressjs.com/en/4x/api.html
[4] Socket.IO v4 documentation — https://socket.io/docs/v4/
[5] MySQL 8.0 Reference Manual, InnoDB Locking — https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html
[6] MySQL 8.0 Reference Manual, InnoDB Transactions — https://dev.mysql.com/doc/refman/8.0/en/innodb-transactions.html
[7] RFC 7519, JSON Web Token (JWT) — https://www.rfc-editor.org/rfc/rfc7519
[8] NIST SP 800-63B, Digital Identity Guidelines: Authentication — https://pages.nist.gov/800-63-3/sp800-63b.html
[9] N. Provos and D. Mazières, "A Future-Adaptable Password Scheme", USENIX ATC 1999 — https://www.usenix.org/legacy/events/usenix99/provos.html
[10] OWASP Top 10 — https://owasp.org/www-project-top-ten/
[11] OWASP Application Security Verification Standard — https://owasp.org/www-project-application-security-verification-standard/
[12] W3C, Web Content Accessibility Guidelines 2.2 — https://www.w3.org/TR/WCAG22/
[13] Brevo API, Send a transactional email — https://developers.brevo.com/reference/sendtransacemail
[14] Brevo API, Get the list of senders — https://developers.brevo.com/reference/getsenders
[15] Fast2SMS developer API documentation — https://docs.fast2sms.com/
[16] TRAI, Telecom Commercial Communications Customer Preference Regulations, 2018 — https://trai.gov.in/
[17] Ministry of Electronics and IT, Digital Personal Data Protection Act, 2023 — https://www.meity.gov.in/data-protection-framework
[18] RFC 8030, Generic Event Delivery Using HTTP Push — https://www.rfc-editor.org/rfc/rfc8030
[19] RFC 8291, Message Encryption for Web Push — https://www.rfc-editor.org/rfc/rfc8291
[20] RFC 8292, Voluntary Application Server Identification for Web Push — https://www.rfc-editor.org/rfc/rfc8292
[21] ISO/IEC 18004:2015, QR Code bar code symbology specification — https://www.iso.org/standard/62021.html
[22] Google Maps URLs — https://developers.google.com/maps/documentation/urls/get-started
[23] Railway documentation — https://docs.railway.com/
[24] GitHub Actions documentation — https://docs.github.com/en/actions
[25] Zod documentation — https://zod.dev/
[26] Recharts documentation — https://recharts.org/
[27] `mysql2` npm package — https://www.npmjs.com/package/mysql2
[28] `node-cron` npm package — https://www.npmjs.com/package/node-cron
[29] `web-push` npm package — https://www.npmjs.com/package/web-push
[30] WHO Regional Office for Europe, *Screening programmes: a short guide* (2020) `[VERIFY: edition and URL]`

Cite in IEEE numeric style, in order of first appearance. Every factual sentence about a technology or regulation carries a citation. Do not cite the reference list itself as evidence for project metrics.

## WRITING STANDARD

- Third person, past tense for what was built, present tense for what the system does.
- One idea per paragraph, 4–6 sentences, no rhetorical questions, no marketing adjectives.
- Define every acronym at first use (JWT, DLT, DPDP, QR, SMS, SPA, CI/CD, ER, FIFO, API).
- Prefer concrete nouns and numbers to adjectives.
- Indian English spelling; SI units; 24-hour times in prose.
- Every chapter opens with two sentences on what it covers and closes with one sentence linking to the next.
- Captions below figures, above tables.

## REVIEWER LENS (grade the draft before returning it)

Score the draft out of 100 using: problem definition 10, background and gap analysis 10, design quality 20, implementation depth 20, testing and evidence 15, report craft 15, viva readiness 10. Revise anything below 70% before output.

An examiner will check:
1. Is the problem real and specific to free camps, not a generic clinic app?
2. Are concurrency claims backed by a described test and a result?
3. Does the notification section admit sandbox/failed states instead of claiming perfect delivery?
4. Is there a traceability matrix from objective to test?
5. Are limitations stated without excuses?
6. Are references real and actually cited in the text?
7. Does the abstract contain numbers, not adjectives?
8. Is personal data absent?

Reject-and-fix list: unsupported superlatives ("best", "revolutionary"), screenshots without captions, diagrams without a body reference, "AI-powered" anywhere, invented statistics, references never cited, claims that SMS was delivered when only accepted by the provider.

## OUTPUT CONTRACT

Return one Markdown document containing all 25 pages in order, with:
- page markers `--- Page N ---` matching the budget;
- headings exactly as in the budget;
- Mermaid code blocks for the five system diagrams;
- numbered captions for figures and tables;
- the reference list and appendix as specified;
- no commentary before or after the document, no questions back to the user.

If any fact needed for a section is missing, insert `[VERIFY: what is needed]` and continue — never invent it.

---8<--- PROMPT END ---8<---
