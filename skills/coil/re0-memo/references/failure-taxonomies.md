# Failure taxonomies

Step 7 of `re0-memo` holds the memo's lesson classes up against the failure breakdowns a field already publishes, so a class the memo never named is found from a source rather than from memory, and a class only the memo names is marked as the cycle's own reading. It checks the memo the way any list written from memory is checked against a field's authorities: kinds of source, one list per source, an alias line and a verdict per class, aligned in one hand-written table, since a memo holds a handful of classes and aligning them is judgment.

## Seed

The seed is the memo's classes at the rung step 5 left them, one line each, written before any source is read. Do not tidy it first: the seed records what the cycle saw.

## Sources

Name the breakdowns that would settle which failures the field knows, in this trust order, and fetch at least one:

| Kind | What it is | Example for a lesson about handing work to another actor |
| --- | --- | --- |
| `standard` | a standards body's document or a canonical textbook | a security standard's access-control requirements; the principle of least privilege |
| `survey` | an academic survey or published taxonomy | a published classification of human error or of organizational accidents |
| `practitioner` | a postmortem collection or a breakdown by someone who ran the work | incident postmortems, a responsibility matrix such as RACI, a military doctrine of delegated command |
| `changelog` | release notes of the tool or platform the work runs on | the platform's notes on what a token or role may and may not do |
| `community` | the field's own forum, read as dated snapshots | recurring questions about what an automated account cannot do |

Each fetched source is saved where the memo is and named the way the memo is, so the project keeps it out of what it ships: the part that lists its failure classes, extracted as plain text and headed with its URL, the time it was fetched and the status the server answered, so a later reader can open what a ruling cites. The raw download (a page, a PDF, a data file) is read and never kept. A source that cannot be fetched is replaced by another of its kind or named in the memo as missing; a remembered taxonomy is a lead to fetch, never a source. A source counts as tried only when a request for it went out and an answer or an error came back, and the memo names it as missing with that status. A source no request could reach, because the run had no way to send one, is written by its kind alone as a lead, never under a remembered title. When no source can be fetched at all, the check still counts as ran, and every memo class stays the cycle's own reading.

## Compare

1. Draw one list per saved source: the source's own failure classes in its own terms and nesting, nothing it does not say.
2. Write one alias line for each class two lists name differently, `Canonical = other name`, merging only names that mean the same thing at the same level.
3. Write the coverage table, one row per class, one column per source and one for the memo, with `x` where a list names it.
4. Rule on each row the memo lacks: `add` (a new lesson class, or a sibling for step 6), `merge` (it belongs inside a memo class, which widens that class's wording) or `drop` (outside this cycle's work), each with a `[source]` citation of a saved source that names it. Weigh a row by the kind of its sources before their count: one a standard names is added unless the memo's scope excludes it on purpose; two lists by one author are one voice.
5. Rule on each memo class no source names: `keep`, saying what the cycle saw that no source writes down, so it stays marked as the cycle's own reading; or `noise`, when it restates another class or names nothing.

## Write

The table and the rulings go into the memo's field check section, each ruling also noted under the lesson it touches. A merged class widens that lesson's wording and runs back through steps 5 and 6. An added class becomes a lesson only when the cycle's own records hold a case of it, and then runs through steps 5 and 6 before any prescription is drafted for it. Until then it stays in that section as a field candidate with its source, since every lesson traces to evidence from the cycle; a case the sibling search of step 6 finds outside the cycle is written beside the candidate as a lead and does not promote it.
