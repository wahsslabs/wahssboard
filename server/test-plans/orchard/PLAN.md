# Orchard – Plan

A small orchard with a farm shop. Cards are written by two people and one agent.

Last tidied: 2031-03-02

- **Person human:** Robin
- **Person kim-berg:** Kim Berg
- **Agent grok:** Grok 4.1

## Backlog

### Water for the north field
<strong>Why:</strong> half the trees in the north field get no water between June and August. <strong>What is known:</strong><br><ul><li><strong>Row 1:</strong> eleven young pears on sandy soil, the hose reaches the first four and the rest are carried by hand in cans</li><li><strong>Row 2:</strong> older apples that manage without help in a normal year, but two of them dropped their fruit early last summer</li><li><strong>Row 3:</strong> plums, planted on the slope, where the water runs off before it has time to sink in &ndash; a ring of bark helped a little</li><li><strong>Row 4:</strong> empty since the storm, kept free so that the cart can turn at the end of the field without damaging the roots</li><li><strong>Row 5:</strong> cherries under a net, the net has to come off before the pipe can be buried and go back on before the birds notice</li><li><strong>Row 6:</strong> quince and medlar, one of each, planted mostly out of curiosity and watered whenever somebody remembers to do it</li><li><strong>Row 7:</strong> the nursery bed, where the new grafts stand in pots and dry out in an afternoon when the wind comes from the east</li></ul><br><strong>Options:</strong> <ol><li>A buried pipe from the well, with a tap at each row</li><li>A tank on the hill that fills by night &rarr; gravity does the rest</li><li>Do nothing this year and count the losses</li></ol><hr><strong>Measured in May:</strong> the well gives 14 litres a minute, a young tree needs about 30 litres a week and an old one next to nothing, so the pump runs less than an hour a day even in a dry month. The pipe costs more than the tank but needs no hill, and the hill belongs to the neighbour, who is friendly but likes to be asked in good time. Prices and drawings: https://example.com/irrigation?rows=7&amp;depth=40 and the drawing in <code>drawings/field-north.svg</code>. <br><br><strong>Decision:</strong> <em>the pipe</em>, with <u>one tap per row</u> and no <s>timer</s> for now. The timer can be added when the first season has shown which rows really need the water, and by then we also know whether the well keeps up when the greenhouse is running at the same time.
- **Value:** high
- **Size:** L
- **Type:** story
- **Assigned:** human
- **Added:** 2031-02-11
- **Id:** 7c1f4a52-0b7e-4c55-9d21-6a0e5b8f3c10

### Labels for the juice bottles
Small batch first. The printer wants <code>.pdf</code>, not <code>.svg</code>.<br><br><strong>Text:</strong> name, year, "contains nothing but apples".
- **Value:** medium
- **Size:** S
- **Type:** task
- **Assigned:** design
- **Added:** 2031-02-12
- **Planned:** 2031-04-01
- **Id:** 0d9b7e3a-51c4-4f0a-8b6e-2f7c9a1d4e55

### Someday
- **Id:** 5e2c8d90-7a3f-4b1c-a6d4-9f0b1e2c3d47

### Bees
Two hives by the hedge. Ask the beekeeper in the village first.
- [x] Find the beekeeper
- [ ] Ask about swarms
  * [ ] and about winter feed
- **Value:** low
- **Size:** XL
- **Type:** story
- **Assigned:** Kim Berg
- **Added:** 2031-01-30
- **Id:** 9a4d6f18-3c2b-4e7d-b5a0-8c7e6d5f4b32

## Discovery

### 🍐 Which pears keep until Christmas – taste test
Six kinds in the cellar since October, one tasting a month.<br>
- **Size:** M
- **Type:** task
- **Assigned:** chat
- **Added:** 2031-01-15
- **Id:** c3b2a190-8d7e-4f6a-9b5c-4d3e2f1a0b98

## Doing

### Shop till: receipts show the wrong year
The date is built from <code>getYear()</code>. Fix it &amp; print ten receipts as a test.
- **Value:** high
- **Size:** XS
- **Type:** bug
- **Assigned:** code
- **Added:** 2031-02-27
- **Started:** 2031-03-01
- **Id:** 2b8e7d6c-5a4f-4392-8170-6f5e4d3c2b1a
> - **2031-03-02 09:40 human (edited 2031-03-02 09:41 human):** Print them on the old paper first.
> - **2031-03-01 16:05 code:** <code>getFullYear()</code> it is.<br>Ten receipts left to print.

## Review

## Waiting

<!-- Cards that wait for somebody outside the farm. -->

### Permit for the road sign
Sent 2031-02-01. They promised an answer within eight weeks.
- **Type:** task
- **Assigned:** grok
- **Added:** 2031-02-01
- **Planned:** 2031-03-29
- **Id:** 4f3e2d1c-0b9a-4887-9665-5443322110ff

## Later

### Cider
- **Type:** story
- **Added:** 2030-11-05
- **Id:** 6d5c4b3a-2918-4706-8f5e-4d3c2b1a0f9e

## Done

### Prune the old trees: rows 1–4
Done in two days. <ul><li>rows 1–2<ul><li>only dead wood</li></ul></li><li>rows 3–4, harder</li></ul>
- **Value:** medium
- **Size:** M
- **Type:** task
- **Assigned:** human
- **Added:** 2031-01-20
- **Started:** 2031-02-03
- **Completed:** 2031-02-05
- **Id:** 8f7e6d5c-4b3a-4291-a807-f6e5d4c3b2a1
