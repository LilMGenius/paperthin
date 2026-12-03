---
name: dedot
disable-model-invocation: true
description: "Review the middle dots (U+00B7) in a Korean passage, field, section, file or folder the writer names, give each dot one verdict, and propose a replacement for an open list or a qualifier attached to a name, keeping every legitimate or protected dot and leaving the text unedited unless the writer asks for the dots to be fixed in place."
---

Review the middle dots in Korean text the writer names, one verdict per dot, and propose a replacement only where a dot strings together an open list or attaches a qualifier to a name.

## Goal

Find every middle dot (U+00B7) in the text the writer named, give each one a single verdict, and propose a replacement for dots in open lists and dots that attach a qualifier to a name. A review never edits the writer's text; a direct fix, made only when the writer asks for one, edits only the spans a review would propose to change. The skill is user-invoked because a dot review is a deliberate request: within the model's reach it would turn every Korean edit into one.

## Workflow

### When this applies

The writer's request sets one of three modes.

- **Review**: the writer asks for a middle-dot or punctuation review of a named Korean passage, field, section, file, selection or folder, including a final pass over text after a rewrite. Everything below applies, and the file stays unchanged.
- **Direct fix**: the writer asks for the dots to be fixed in the file. Apply the judgment below to each dot (legitimate and protected dots stay, each list keeps its relation), write each change's leading proposed span, leave a dot only the writer can decide as written and ask about it, and change nothing else. Report in the form under The report with three differences: the count line's figure to change counts the dots changed, the changes made (each with any alternative span) take the place of proposals, and the last item keeps the basis line but names each edited file, or says no file needed a change, instead of saying the file is unchanged.
- **Any other task** (a summary, a general copyedit or spelling pass, a check of other punctuation marks such as commas or quotation marks, a translation, a rewrite): do that task as asked, at the full reach it calls for, and leave this skill out of it. Nothing of the review's form carries over: no count line, no per-dot verdicts, no kept or excluded lists, no dots set aside as undecided, no basis line, no statement that the file was unchanged, and no mention of this skill, its rules or the fact that it was not used. The restraint below (only the separators change, the comma comes first, one verdict per dot, nothing said about other marks) shapes middle-dot proposals and nothing else; it never narrows another task. Such a task covers everything it asks for (in a copyedit: spelling, spacing, wording, other punctuation, sentence flow), gives each problem the fix that reads most naturally rather than the smallest one, and offers alternatives wherever a careful editor would; in a copyedit, middle dots are ordinary editing like any other mark.

### Scope

The scope is exactly what the writer named. If a named file or path does not exist, say which path you looked for, mention a similarly named file nearby only as a question, and stop without reviewing anything. Create, rename or edit no file, not even a temporary extract, beyond the dot edits a direct fix asks for. When the scope is part of a file (a field such as a store-listing description, the section under one heading), find its first and last line and pass them with `--lines` on that file alone, one run per file, since the range applies to every file in a run. Dots outside the scope are neither judged nor counted; one line saying that other parts also contain middle dots, with an offer to review them on request, is enough.

### Finding the dots

Run `node scripts/find.mjs <file-or-folder> [--lines A-B] [--json]`. It lists every U+00B7 in scope with its line, column, a kind and the line text, then the in-scope total, the dots outside `--lines`, and any look-alike characters (U+318D ㆍ, U+2027 ‧, U+30FB ・ and others), which are different characters: never counted, never changed, mentioned only as not in scope. The kinds `code`, `url`, `quote`, `digits`, `formula`, `catalan` and `bullet` are protected contexts it recognised mechanically, and they stay in the count. `review` is everything else: read each in its full sentence or row and judge it below, and still check it for a protected context the script cannot see, such as a proper name or a quotation that runs across lines. The script is your instrument; the report talks about the writer's text, never about the script, its kinds or exit codes. A file it names as not UTF-8 was not read: tell the writer its dots were not reviewed, and never report it as holding none. If you read files any other way, decode them as UTF-8 explicitly, never in the system's default encoding.

### Legitimate dots: keep

Two answers from the National Institute of Korean Language's online Q&A, 온라인가나다 324634 and 327303, keep the middle dot in three roles and call for a comma, or 및, when the dot only strings together a list that could go on.

1. A set closed under one criterion: the items are the whole set. The sentence may close it by stating the count (세 과목인 국어·영어·수학), or common knowledge closes it with no criterion stated (동·서·남·북, 12 months, the days of a week, the four seasons). Keep a commonly closed set without asking.
2. Paired phrases: two words read as one pair or opposite (남·녀, 노·사, 여·야, 수입·수출).
3. An element shared between words, written once: 출·퇴근 (출근, 퇴근), 국·공립, 장·단점.

Closure is judged by meaning, never by how many dots there are: a two-item list can be open and a five-item list closed.

### Names and qualifiers

A qualifier is what a dot attaches to a name, in one of two kinds: another name for the same subject (an alias, abbreviation, original-language name or former name), or a detail that describes the subject (a year, age, role, code or product). Another name goes in parentheses right after the primary name. Inside them, a former name takes 옛, 구 or 전 before it (A · B, where B is A's former name, becomes A(옛 B)). A describing detail goes in the surrounding sentence when it reads as part of it (홍길동 · 대표 becomes 홍길동 대표), and otherwise in parentheses after the name, as Korean prose writes an age, life years or a code (홍길동 · 34세 becomes 홍길동(34세)). Two qualifiers in one pair of parentheses stay there and take a comma between them, whatever their kinds (엑스(X·옛 트위터) becomes 엑스(X, 옛 트위터), and 홍길동(7·남) becomes 홍길동(7, 남)); a dot within a single qualifier, as between two people who share one role, is judged like any other dot. In a field that holds only names, each kind goes in its own field (an alias field, a description field) where the layout has one, and in parentheses where it does not. Never propose a middle dot or a dash, spaced or not, between a name and a qualifier or between two qualifiers.

### Open lists: change

A list is open when its items are examples of a larger class. Markers usually say so (등, 같은, 처럼, 따위, 을 비롯한, 예를 들면), or the writer says the items are a selection. With neither, the sentence's meaning decides, and a list whose closure only the writer knows is a question (next section).

### When only the writer knows: ask

Ask instead of deciding when the text cannot settle a dot and only the writer can: whether listed items are the whole set (values or members someone mentioned, a team's own list), or whether what follows a name is another name for it, a detail describing it, or a separate thing in a list. Quote the span, say what would decide it (whether these are all of them; whether the second expression names the same subject, describes it, or is a separate thing), and write no replacement in any form: not a conditional one (열린 나열이라면 ...로), not a version to use later. It counts as undecided. Do not ask about a set the sentence or common knowledge already closes.

### Protected: never proposed

A dot in one of these contexts counts as excluded, even where it also plays a keep role above. Quoted text (inside double or single quotation marks, single quotes that set off a term or add emphasis included, even when it looks like a list); a dot inside one proper name (a company, product, work or event), kept even when the name is also a pair; chemical formulas and mathematics; a dot between two digits, whether in a date or digit group (6·25, 4·19, a decimal written with a dot) or sharing an element (3·4분기); Catalan l·l; a dot used as a list marker at the start of a line; markup syntax, code, and URLs. A dot between separately named things (brands, products, tools) is not inside a name: judge it like any other, as a list or as a name joined to a qualifier.

### Proposing a replacement

In a review, one proposal per qualified name or open list, covering all of its separator dots. Give the location (file and line), the original span copied exactly, character for character, including any list marker (등, 같은) so the writer can find it, the proposed span, and a short reason naming the qualifier's kind or explaining why the list is open. A proposal leads with one proposed span; a connective or slash the options below allow follows it as an alternative span in the same proposal, and adds no verdict and no count. Then re-read every proposed span in its sentence for particles and spacing.

For an open list, choose a replacement that fits its context.

- In prose, the comma: A·B·C 등 becomes A, B, C 등. Only the separators change; every item, the marker and all other wording and punctuation stay.
- A connective is a second option only when it keeps the items' relation and reads naturally: 및 or 와/과 when the items go together (all of them apply), 이나 or 또는 when they are alternatives (one is chosen). When the items are alternatives, say in the reason that an and-word would change the meaning. 및 right before 등 often reads heavy; the comma alone is then the better offer.
- A slash may be offered as a third option, beside the comma and never instead of it, for two or three items in running prose that are each a single noun with no particle, modifier or clause attached (수영·러닝 can also be 수영/러닝, written without spaces), when the sentence does not need to say whether the items go together or are alternatives. Four or more items, or any item of more than one word, take the comma or the connective only. A slash never joins two names for the same subject; those take parentheses.
- In a label row whose layout already separates the items (tags or chips the writer describes as separate, menu or nav items, one item per cell), drop the dots and leave plain spacing with no new mark. A closed or paired label row stays as it is.

### The report

Write to the writer in the language of their request (not the language of the text under review), about their text:

1. One opening line with the counts in dots: in-scope U+00B7 total, how many to change, kept, excluded as protected, and undecided, summing to the total. Digit and date dots are in the total; look-alikes and out-of-scope dots are not.
2. The proposals.
3. The questions, each with no replacement.
4. Kept dots with their role and excluded dots with their protected category, each with line and span.
5. The basis line from Evidence, and that the file was not changed.

Give each dot one verdict; an answer that offers both a change and a keep for one dot is weaker than either. When nothing needs to change, say so plainly and propose nothing. The review says nothing about anything except middle dots: no notes on spelling, spacing, grammar, dates, wording or other punctuation, not even as an out-of-scope aside. That silence belongs to the review alone; any other task covers everything it asks for.

## Rules

### Evidence

For a name proposal, name the basis of the move it makes. For parentheses, name [한글 맞춤법's punctuation appendix, item 10 (소괄호)](https://korean.go.kr/kornorms/regltn/regltnView.do?regltn_code=0001), whose rule (2) puts the original-language form in parentheses beside the Korean and whose rule (1) puts a note or supplement, such as a describing detail, in parentheses; for an abbreviation, also name [the Microsoft Style Guide](https://learn.microsoft.com/en-us/style-guide/acronyms), which puts an acronym in parentheses after the spelled-out term. For a describing detail moved into the sentence, or either kind moved into its own field, name [Wikidata label guidance](https://www.wikidata.org/wiki/Help:Label), which puts disambiguating details in the description rather than the label and lists other names as aliases. When a proposal puts an alias or former name in parentheses or marks a former name, say that this is this skill's own extension of these sources. For a comma between two qualifiers in one pair of parentheses, name the same appendix's [item 4 (쉼표)](https://korean.go.kr/kornorms/regltn/regltnView.do?regltn_code=0001), whose rule (1) puts a comma between items of equal standing listed together, as two qualifiers of one name are, and say that applying that rule inside parentheses is this skill's own extension. The two rulings below do not address qualifiers.

Name both rulings, 온라인가나다 324634 and 327303, as the basis for keeping the three roles and for the comma or 및 in prose. When the report offers a slash or a label row's spacing, say that it is this skill's own rule, not part of the rulings; when it offers 와/과, 이나 or 또는, say that it was chosen from the sentence's meaning and is not what the rulings test (및 itself is in the rulings). Say nothing about an option the report did not offer. Cite no statistics or detector studies, and claim no benefit beyond matching the rulings.

## Verification

Before finishing, confirm that the opening counts sum to the in-scope total, that every proposal carries its location, exact original span, proposed span and reason, with any alternative inside it, that no question carries a replacement, and that the file is unchanged unless the writer asked for the dots to be fixed directly, in which case every dot left as written is named with its reason or question. In any other task, confirm the answer carries none of the review's form.
