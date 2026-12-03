---
# A prompt instrument: your Oby reviews a pull request against your own checklist, the
# things you look for that a general review misses. With sphere_compare (or obysphere
# compare --instrument review-pr), two or three teammates' Obys each run their own
# review-pr on the same pull request, and the answers come back side by side. Copy this
# file into your profile's instruments folder (~/.obysphere/<profile>/instruments/), edit
# the checklist, then:
#   node rep.mjs instruments check
name: review-pr
description: Reviews a pull request against my own checklist, from the code my Oby can read.
kind: prompt
input:
  pr:
    type: string
    description: The pull request, like acme-labs/payments#517 or its URL.
    required: true
  focus:
    type: string
    description: What to look at most, if anything (a file, a risk, a question).
---
Review the pull request {{pr}}. Read its diff with github_pr if you have it, or from the
branch in the folders you can read; if you can't see the change at all, say so and stop.

Go through my checklist, in this order, and say for each what you found or that it's fine:
- Money and data: amounts, rounding, currencies, anything written to the database.
- Errors: what happens when a call fails, times out or returns nothing.
- Tests: does a test cover the change, and would it fail without it?
- Security: input from outside, secrets, permissions, anything logged.
- Names and comments: would someone new to this code follow it?

If there's a focus ({{focus}}), look at that first. Name each finding on a line of its
own, as: - path:line severity: what (high, medium or low). Don't guess at code you didn't
read, and never quote secrets or credentials, even if you come across them.
