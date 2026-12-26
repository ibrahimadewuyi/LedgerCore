---
name: build
description: Build, verify and push a feature whose LLD I have approved
argument-hint: "[feature]"
disable-model-invocation: true
---
Feature: $ARGUMENTS

1. Check `docs/lld/<feature>.md` exists and I agreed to it in words. If not, stop and run /design.
2. Run the `implementer` agent. Wait for it. If it raises a design question, bring it to me.
3. Then run the `test-and-ship` agent. Never run the two at the same time.
4. If verification fails, explain the failure to me as a lesson, then send it back to `implementer`.
   After two failed rounds, stop and discuss.
5. Finish with steps 7 and 8 of the loop in CLAUDE.md.
