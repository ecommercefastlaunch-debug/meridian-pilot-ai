# Campaign execution (what the server does after approval)

You do not execute. For reference, after one approval of the exact ads, audiences, budgets and
schedule, durable jobs run in this order and record every step:

1. Re-check the approval (batch version, every audience version, policy hash, budget limits).
2. Create any audiences the plan needs (lookalike, website), once each (client reference), then
   wait until Meta says they are ready (`delivery_status` 200). Waiting does not use up retries.
3. Create the campaign (no campaign budget), one ad set per audience and the ads, all **paused**.
   Existing posts are used through a creative that points at the same post id; no new post.
4. Read back each object: status, budget, start/end, and effective targeting (audience and interest
   ids, plus Meta's targeting description). Any difference blocks activation.
5. Activate only where the environment allows it and only after a clean read-back; Meta holds
   delivery until the approved start time. Staging stops at verified paused drafts.

An ambiguous write (timeout) is looked up on Meta by its client reference before anything is
created again. A refusal (invalid targeting, deleted post) is not retried blindly: the row fails
with the reason and the person decides. A missed start time is never caught up: it needs a new
time and a new approval.
