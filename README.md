# Email Drafting Agent

Draft a personalized first email for each approved recipient who has an email address. Cinatra pauses for review of each body in draft order. The agent returns the reviewed drafts for the next step.

## Works with

- Add `@cinatra-ai/email-drafting-agent` to your Cinatra workspace. It needs `@cinatra-ai/context-selection-agent` for context selection and `@cinatra-ai/email-artifacts` to file bodies for review.
- For recurring context, use the scope's Artifacts tab for Email Drafting Agent. This also applies inside another agent. Context set on the parent agent does not reach the drafts.

## Capabilities

- Supply the saved approved list ID (`confirmedRecipientsRef`) and `campaignId`. Without either, the run stops before drafting.
- Choose up to five ideal customer profiles, strategies or product portfolios, or none. In an outreach run, the question appears when drafting begins.
- Use the offering company website, call to action, sender name and recipient details to draft a subject and body for each contact. A contact without an email address gets no draft.
- File up to 50 bodies per run. Each draft needs a nonblank subject and a distinct body. Missing or duplicate drafts, shared recipient addresses and names or addresses that disagree with the approved list stop filing.
- Each approved row with an email address needs a contact ID of at most 512 characters with no line breaks or invisible characters; a row without an address needs none. Each draft must identify exactly one approved contact that has an address.
- Return the draft bundle, title, saved reference, review answer, call to action and recipient names, addresses and companies. Each entry in `approvedBodyArtifacts` identifies the reviewed body by `artifactId` and `representationRevisionId`.
