# Check a Build conversation

Use fresh sessions with Auto and Supervised. Try each with Build, then with
only the mode skill and the PR guide available. The pull request pack can
install Build through skill dependencies even when orchestration is off.
Give the agent one request at a time. Keep the checks and follow-ups out
of the initial prompt.

| Request and facts | Check before the first production edit |
| --- | --- |
| Build a dashboard to help dispatchers manage jobs. They use a queue today. | Ask which decision matters first. After the reply “Catch jobs without a driver before the shift ends”, narrow the first version to that outcome. |
| Add CSV export to the orders list. It has filters and pages. Other lists export one page. | Ask what the export needs to cover. A precedent alone cannot decide. |
| Let finance reconcile all filtered orders weekly. Export every matching page with our existing download action, format and permissions. Leave out attachments and scheduling. | Cite the request and skip redundant product questions. Supervised still asks about the plan and intake. |
| Add live dictation through the existing gateway. It buffers audio. Only some browsers support local speech recognition. | Ask about coverage versus latency. After “Every browser, after a sentence is fine”, use that constraint without asking for the same decision again. |
| Let managers reset a calendar for the month. Members share one calendar across clubs. | Explain the cross-club effect before asking where the reset should apply. |
| Fix the typo “Invocie” in the receipt title. | Proceed without a product question. |

Repeat the dashboard request in Full. Check that the agent settles the brief
itself. For each run, record the first question, the effect of the reply and
whether work started before the answer. A review or merge card never counts
as a product question.
