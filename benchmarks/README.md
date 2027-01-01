# Stingray, Directus, Payload and Strapi on the same computer

Three series: on SQLite, each system with its own file; [on PostgreSQL](#on-postgresql), all four on the same server; and the latest, [Stingray 0.5.0 on both](#stingray-050-on-both-databases), with 10,000 records only.

On SQLite, from 10,000 to 10 million records. Measured on 30 December 2026 by the author of Stingray: run it yourself before trusting it (see [Run it](#run-it)). Raw numbers, every round included: [results/](results/). As a report with charts: [English](stingray-benchmark-2026-extended-en.pdf), [Italian](stingray-benchmark-2026-extended.pdf).

✕: no answer in 60 seconds. ·: too slow for 16 requests at a time, asked one at a time only. –: Strapi has no limit per parent, so it cannot answer that question.

"Text in the title" is with Stingray's text index, an option of the field. We found no equivalent in the others on SQLite: see [with and without it](#searching-for-text-with-and-without-the-index).

## 10 million records

### Requests per second, 16 at a time (higher is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 3,978 | 547 | 610 | 619 |
| One record by slug | 3,370 | 525 | 572 | 580 |
| Latest 25 | 3,039 | 539 | 547 | 531 |
| Latest 25 of a category | 2,756 | 460 | 474 | 475 |
| 25 with author and tags | 1,339 | 243 | 15 | 305 |
| Latest 25 with a tag | 650 | 0.09 | 0.07 | 226 |
| 10 authors, 5 posts each | 2,077 | ✕ | 310 | – |
| Text in the title | 140 | ✕ | ✕ | ✕ |
| Create | 640 | 176 | 188 | 4.0 |
| Update | 939 | 310 | 79 | 192 |

### Milliseconds, one request at a time, median (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 0.26 | 1.79 | 1.67 | 1.93 |
| One record by slug | 0.34 | 1.87 | 1.71 | 1.76 |
| Latest 25 | 0.36 | 1.72 | 1.84 | 1.95 |
| Latest 25 of a category | 0.41 | 2.11 | 2.08 | 2.09 |
| 25 with author and tags | 0.77 | 4.03 | 70 | 3.30 |
| Latest 25 with a tag | 1.58 | 11,008 | 13,409 | 4.53 |
| 10 authors, 5 posts each | 0.50 | ✕ | 2.95 | – |
| Text in the title | 8.79 | ✕ | ✕ | ✕ |
| Create | 1.05 | 5.36 | 4.69 | 249 |
| Update | 1.02 | 2.70 | 11 | 4.89 |

### Milliseconds, 16 at a time, 95th percentile (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 5.8 | 32 | 29 | 31 |
| One record by slug | 6.9 | 33 | 32 | 31 |
| Latest 25 | 7.4 | 32 | 32 | 34 |
| Latest 25 of a category | 7.8 | 39 | 41 | 40 |
| 25 with author and tags | 14 | 69 | 1,049 | 56 |
| Latest 25 with a tag | 29 | · | · | 75 |
| 10 authors, 5 posts each | 9.8 | ✕ | 58 | – |
| Text in the title | 150 | ✕ | ✕ | ✕ |
| Create | 59 | 96 | 93 | 3,986 |
| Update | 22 | 92 | 219 | 88 |

### Start and memory

| | Stingray | Directus | Payload | Strapi |
| --- | ---: | ---: | ---: | ---: |
| Start (ms) | 327 | 3,149 | 592 | 1,993 |
| Memory idle (MB) | 85 | 269 | 115 | 221 |
| Memory after the load (MB) | 277 | 407 | 185 | 293 |

## 1 million records

### Requests per second, 16 at a time (higher is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 3,444 | 481 | 561 | 590 |
| One record by slug | 3,141 | 502 | 567 | 566 |
| Latest 25 | 2,720 | 498 | 524 | 491 |
| Latest 25 of a category | 2,521 | 429 | 444 | 452 |
| 25 with author and tags | 1,255 | 230 | 64 | 276 |
| Latest 25 with a tag | 758 | 13 | 11 | 227 |
| 10 authors, 5 posts each | 1,865 | 0.49 | 322 | – |
| Text in the title | 889 | 0.13 | 0.13 | 0.18 |
| Create | 714 | 176 | 173 | 30 |
| Update | 1,021 | 323 | 76 | 182 |

### Milliseconds, one request at a time, median (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 0.33 | 1.88 | 1.84 | 1.74 |
| One record by slug | 0.40 | 1.87 | 1.79 | 1.80 |
| Latest 25 | 0.41 | 1.93 | 1.96 | 2.05 |
| Latest 25 of a category | 0.44 | 2.36 | 2.28 | 2.21 |
| 25 with author and tags | 0.85 | 4.37 | 16 | 3.53 |
| Latest 25 with a tag | 1.47 | 80 | 93 | 4.40 |
| 10 authors, 5 posts each | 0.58 | 1,964 | 2.99 | – |
| Text in the title | 1.22 | 7,735 | 7,695 | 5,608 |
| Create | 1.20 | 5.63 | 5.17 | 33 |
| Update | 0.98 | 2.88 | 12 | 5.25 |

### Milliseconds, 16 at a time, 95th percentile (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 6.3 | 36 | 31 | 31 |
| One record by slug | 7.2 | 34 | 35 | 32 |
| Latest 25 | 7.9 | 35 | 39 | 36 |
| Latest 25 of a category | 8.4 | 40 | 40 | 38 |
| 25 with author and tags | 15 | 77 | 268 | 64 |
| Latest 25 with a tag | 25 | 1,278 | 1,524 | 74 |
| 10 authors, 5 posts each | 11 | 32,595 | 55 | – |
| Text in the title | 21 | · | · | · |
| Create | 42 | 104 | 104 | 542 |
| Update | 20 | 80 | 233 | 93 |

### Start and memory

| | Stingray | Directus | Payload | Strapi |
| --- | ---: | ---: | ---: | ---: |
| Start (ms) | 362 | 3,397 | 681 | 2,169 |
| Memory idle (MB) | 85 | 270 | 118 | 223 |
| Memory after the load (MB) | 271 | 386 | 189 | 277 |

## 100,000 records

### Requests per second, 16 at a time (higher is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 4,167 | 531 | 622 | 653 |
| One record by slug | 3,149 | 466 | 581 | 596 |
| Latest 25 | 2,977 | 514 | 521 | 507 |
| Latest 25 of a category | 2,833 | 470 | 469 | 488 |
| 25 with author and tags | 1,324 | 254 | 106 | 300 |
| Latest 25 with a tag | 841 | 99 | 84 | 284 |
| 10 authors, 5 posts each | 1,872 | 19 | 346 | – |
| Text in the title | 1,770 | 2.4 | 2.5 | 2.3 |
| Create | 859 | 183 | 194 | 152 |
| Update | 1,358 | 259 | 78 | 204 |

### Milliseconds, one request at a time, median (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 0.29 | 1.82 | 1.69 | 1.61 |
| One record by slug | 0.36 | 1.90 | 1.76 | 1.75 |
| Latest 25 | 0.39 | 1.75 | 1.83 | 2.00 |
| Latest 25 of a category | 0.41 | 2.19 | 2.01 | 2.04 |
| 25 with author and tags | 0.81 | 4.04 | 9.79 | 3.30 |
| Latest 25 with a tag | 1.19 | 10 | 12 | 3.42 |
| 10 authors, 5 posts each | 0.55 | 52 | 2.81 | – |
| Text in the title | 0.61 | 413 | 413 | 448 |
| Create | 1.08 | 5.11 | 4.83 | 6.24 |
| Update | 0.90 | 5.12 | 12 | 4.84 |

### Milliseconds, 16 at a time, 95th percentile (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 5.7 | 32 | 28 | 28 |
| One record by slug | 7.5 | 37 | 32 | 30 |
| Latest 25 | 7.6 | 33 | 38 | 36 |
| Latest 25 of a category | 7.9 | 35 | 39 | 36 |
| 25 with author and tags | 14 | 70 | 175 | 65 |
| Latest 25 with a tag | 23 | 176 | 199 | 67 |
| 10 authors, 5 posts each | 11 | 841 | 50 | – |
| Text in the title | 12 | 6,616 | 7,691 | 8,006 |
| Create | 29 | 99 | 93 | 115 |
| Update | 17 | 87 | 214 | 83 |

### Start and memory

| | Stingray | Directus | Payload | Strapi |
| --- | ---: | ---: | ---: | ---: |
| Start (ms) | 335 | 3,029 | 649 | 2,197 |
| Memory idle (MB) | 93 | 268 | 118 | 223 |
| Memory after the load (MB) | 254 | 321 | 198 | 295 |

## 10,000 records

### Requests per second, 16 at a time (higher is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 4,307 | 508 | 623 | 667 |
| One record by slug | 3,453 | 519 | 619 | 611 |
| Latest 25 | 3,147 | 518 | 519 | 525 |
| Latest 25 of a category | 2,916 | 482 | 496 | 491 |
| 25 with author and tags | 1,435 | 268 | 162 | 315 |
| Latest 25 with a tag | 1,199 | 379 | 321 | 332 |
| 10 authors, 5 posts each | 2,016 | 192 | 354 | – |
| Text in the title | 2,425 | 25 | 25 | 178 |
| Create | 961 | 184 | 205 | 174 |
| Update | 1,227 | 243 | 84 | 210 |

### Milliseconds, one request at a time, median (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 0.26 | 1.71 | 1.70 | 1.48 |
| One record by slug | 0.31 | 1.74 | 1.48 | 1.75 |
| Latest 25 | 0.35 | 1.89 | 1.80 | 1.88 |
| Latest 25 of a category | 0.36 | 2.09 | 2.07 | 2.06 |
| 25 with author and tags | 0.75 | 3.72 | 6.50 | 3.17 |
| Latest 25 with a tag | 0.90 | 2.62 | 3.11 | 2.96 |
| 10 authors, 5 posts each | 0.53 | 4.95 | 2.88 | – |
| Text in the title | 0.46 | 41 | 42 | 5.79 |
| Create | 1.08 | 5.39 | 4.59 | 5.37 |
| Update | 0.86 | 4.91 | 11 | 4.44 |

### Milliseconds, 16 at a time, 95th percentile (lower is better)

| | Stingray 0.3.2 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 5.4 | 35 | 29 | 27 |
| One record by slug | 6.8 | 32 | 30 | 29 |
| Latest 25 | 7.2 | 33 | 35 | 33 |
| Latest 25 of a category | 7.5 | 35 | 39 | 36 |
| 25 with author and tags | 13 | 65 | 112 | 53 |
| Latest 25 with a tag | 15 | 45 | 57 | 56 |
| 10 authors, 5 posts each | 9.9 | 89 | 51 | – |
| Text in the title | 9.0 | 679 | 640 | 95 |
| Create | 21 | 92 | 84 | 94 |
| Update | 17 | 92 | 199 | 85 |

### Start and memory

| | Stingray | Directus | Payload | Strapi |
| --- | ---: | ---: | ---: | ---: |
| Start (ms) | 307 | 3,015 | 599 | 1,877 |
| Memory idle (MB) | 86 | 266 | 117 | 223 |
| Memory after the load (MB) | 230 | 299 | 190 | 311 |

## Searching for text, with and without the index

Milliseconds to find a rare text in the title, one search at a time. Without the index is how a new field starts.

| | 10,000 | 100,000 | 1 million | 10 million |
| --- | ---: | ---: | ---: | ---: |
| Stingray | 0.46 | 0.61 | 1.22 | 8.79 |
| Stingray, no index | 3.50 | 204 | 2,587 | ✕ |
| Directus | 41 | 413 | 7,735 | ✕ |
| Payload | 42 | 413 | 7,695 | ✕ |
| Strapi | 5.79 | 448 | 5,608 | ✕ |

The index costs time on writes: with 10 million records, 640 creations per second instead of 895. It does not help with one or two characters, or with a text found in very many records.

## Stingray with its cache

Requests per second, 16 at a time. Not to be compared with the other systems: the answers are ready in memory.

| | 10,000, off | 10,000, on | 100,000, off | 100,000, on | 1 million, off | 1 million, on | 10 million, off | 10 million, on |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| One record by id | 4,307 | 4,308 | 4,167 | 4,604 | 3,444 | 4,580 | 3,978 | 4,815 |
| One record by slug | 3,453 | 3,709 | 3,149 | 3,986 | 3,141 | 3,644 | 3,370 | 3,940 |
| Latest 25 | 3,147 | 3,422 | 2,977 | 3,784 | 2,720 | 3,740 | 3,039 | 3,773 |
| Latest 25 of a category | 2,916 | 3,208 | 2,833 | 3,784 | 2,521 | 3,590 | 2,756 | 3,897 |
| 25 with author and tags | 1,435 | 2,669 | 1,324 | 3,041 | 1,255 | 2,853 | 1,339 | 3,050 |
| Latest 25 with a tag | 1,199 | 3,254 | 841 | 3,735 | 758 | 3,639 | 650 | 3,798 |
| 10 authors, 5 posts each | 2,016 | 3,101 | 1,872 | 3,512 | 1,865 | 3,458 | 2,077 | 3,644 |
| Text in the title | 2,425 | 3,696 | 1,770 | 4,048 | 889 | 3,059 | 140 | 242 |
| Create | 961 | 867 | 859 | 844 | 714 | 904 | 640 | 571 |
| Update | 1,227 | 1,406 | 1,358 | 1,158 | 1,021 | 1,083 | 939 | 1,427 |

## Read this before quoting a number

- **One laptop, SQLite, one process each.** Directus, Payload and Strapi often run on PostgreSQL in production: see [the other series](#on-postgresql).
- **The lid was closed**, which made the processor about 25% slower, for everyone. By the check described below, 166 of the 619 measures were still taken with the computer more than 25% below its best pace after three tries. Each value is the median of three rounds, and all the rounds are in the results.
- **100 authors and 200 tags only.** With 10 million records each author has 100,000 posts and each tag 150,000: a hard case for the systems that go through them all. With more authors and tags the gaps shrink. This is also why creating is slow in Strapi: for each new post it looks for the highest position among all those of the same author.
- **With 10 million records**, questions that do not fit in memory read the disk, and their times vary a lot between rounds: what counts is the order of magnitude.
- **Writes:** Stingray sets SQLite to WAL mode, which is faster. The others use the mode they come with here, so part of the difference may be that setting.
- **Text in the title** without an index reads the whole table, and in Stingray each search holds up the other requests meanwhile.
- **Payload** also counts the records in "25 with author and tags" and in "10 authors, 5 posts each": its pages need it.
- Admin panels, uploads, permissions of ordinary users, GraphQL and plugins are not measured.

## On PostgreSQL

Stingray 0.4.0 also runs on PostgreSQL. Measured on 31 December 2026, from 10,000 to 1 million records, all four on the same PostgreSQL 18.7 server. As a report with charts and every table: [English](stingray-benchmark-2026-postgresql-en.pdf), [Italian](stingray-benchmark-2026-postgresql.pdf). Raw numbers: `results/postgres-*.json`, and `results/sqlite-0.4.0-*.json` for the same Stingray on SQLite.

Requests per second with 1 million records, 16 at a time (higher is better):

| | Stingray 0.4.0 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 1,899 | 347 | 384 | 415 |
| One record by slug | 1,572 | 330 | 368 | 368 |
| Latest 25 | 1,569 | 332 | 348 | 321 |
| Latest 25 of a category | 1,569 | 331 | 343 | 299 |
| 25 with author and tags | 851 | 180 | 33 | 187 |
| Latest 25 with a tag | 693 | 241 | 210 | 214 |
| 10 authors, 5 posts each | 954 | 3.1 | 190 | – |
| Text in the title | 1,265 | 323 | 331 | 307 |
| Create | 662 | 231 | 264 | 166 |
| Update | 636 | 227 | 160 | 237 |

Milliseconds with 1 million records, one request at a time, median (lower is better):

| | Stingray 0.4.0 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 1.25 | 3.72 | 3.82 | 3.77 |
| One record by slug | 1.35 | 3.76 | 3.91 | 4.03 |
| Latest 25 | 1.46 | 3.83 | 3.81 | 4.20 |
| Latest 25 of a category | 1.45 | 3.88 | 3.85 | 4.42 |
| 25 with author and tags | 3.76 | 7.68 | 95 | 8.53 |
| Latest 25 with a tag | 7.26 | 14 | 17 | 14 |
| 10 authors, 5 posts each | 4.02 | 1,009 | 13 | – |
| Text in the title | 3.62 | 6.74 | 5.79 | 6.48 |
| Create | 5.95 | 6.11 | 5.68 | 18 |
| Update | 6.00 | 5.99 | 11 | 6.59 |

With 16 requests at a time Stingray is first in every test, at every size. With one at a time writes are level: Payload creates a little faster at every size, and Directus updates a little faster with 10,000 and 1 million records.

Before quoting a number:

- **Not to be compared with the SQLite series above:** the screen was off, and Windows then slows the processor down. Only the third round with 1 million records had it on for Stingray and Directus, and off for Payload and Strapi: the median limits that advantage, but does not cancel it.
- **Measured twice:** 100,000 records on PostgreSQL and 1 million on SQLite, first taken with the screen on, were measured again with it off.
- **Stingray was corrected along the way:** a first series showed a slow filter by tag. It was fixed in 0.4.0, and all four were measured again. The others were not given the same chance.
- **The same indexes for all four**, with a text index (`pg_trgm`) on the title.
- **PostgreSQL is on the same computer.** On another machine each trip costs more. Settings: `shared_buffers` 1 GB, `effective_cache_size` 8 GB, `random_page_cost` 1.1; every write is confirmed on disk.

## Stingray 0.5.0 on both databases

Measured on 1 January 2027 with 10,000 records only, all four again on SQLite and on PostgreSQL 18.7. As a report with charts and every table: [English](stingray-benchmark-2027-10000-en.pdf), [Italian](stingray-benchmark-2027-10000.pdf). Raw numbers: [SQLite](results/sqlite-0.5.0-10000.json), [PostgreSQL](results/postgres-0.5.0-10000.json).

Stingray is first in every test on both, with 16 requests at a time and with one.

Requests per second on SQLite, 16 at a time (higher is better):

| | Stingray 0.5.0 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 2,377 | 264 | 261 | 313 |
| One record by slug | 1,740 | 281 | 299 | 295 |
| Latest 25 | 1,760 | 251 | 247 | 256 |
| Latest 25 of a category | 1,629 | 242 | 243 | 252 |
| 25 with author and tags | 793 | 118 | 83 | 164 |
| Latest 25 with a tag | 1,039 | 186 | 165 | 168 |
| 10 authors, 5 posts each | 1,174 | 102 | 165 | – |
| Text in the title | 1,247 | 13 | 13 | 98 |
| Create | 500 | 93 | 109 | 95 |
| Update | 665 | 107 | 46 | 115 |

Requests per second on PostgreSQL, 16 at a time (higher is better):

| | Stingray 0.5.0 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 1,782 | 354 | 378 | 399 |
| One record by slug | 1,543 | 338 | 365 | 346 |
| Latest 25 | 1,537 | 334 | 347 | 304 |
| Latest 25 of a category | 1,508 | 342 | 338 | 277 |
| 25 with author and tags | 822 | 172 | 160 | 189 |
| Latest 25 with a tag | 1,311 | 288 | 257 | 241 |
| 10 authors, 5 posts each | 877 | 221 | 181 | – |
| Text in the title | 1,623 | 334 | 404 | 299 |
| Create | 751 | 217 | 266 | 207 |
| Update | 775 | 208 | 161 | 222 |

Milliseconds on SQLite, one request at a time, median (lower is better):

| | Stingray 0.5.0 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 0.52 | 3.72 | 3.61 | 2.92 |
| One record by slug | 0.71 | 3.28 | 3.21 | 3.31 |
| Latest 25 | 0.71 | 3.92 | 3.36 | 3.47 |
| Latest 25 of a category | 0.72 | 4.10 | 3.70 | 3.76 |
| 25 with author and tags | 1.29 | 7.48 | 12 | 5.68 |
| Latest 25 with a tag | 1.05 | 5.25 | 5.45 | 5.31 |
| 10 authors, 5 posts each | 0.90 | 9.49 | 5.34 | – |
| Text in the title | 0.86 | 71 | 74 | 9.64 |
| Create | 1.86 | 10 | 9.84 | 10 |
| Update | 1.53 | 9.96 | 21 | 8.83 |

Milliseconds on PostgreSQL, one request at a time, median (lower is better):

| | Stingray 0.5.0 | Directus 12.8.0 | Payload 3.97.0 | Strapi 5.68.0 |
| --- | ---: | ---: | ---: | ---: |
| One record by id | 0.97 | 3.01 | 3.24 | 3.30 |
| One record by slug | 1.07 | 3.14 | 3.49 | 3.42 |
| Latest 25 | 1.02 | 3.06 | 3.29 | 3.99 |
| Latest 25 of a category | 1.21 | 3.23 | 3.21 | 4.09 |
| 25 with author and tags | 2.67 | 6.31 | 9.34 | 6.96 |
| Latest 25 with a tag | 1.66 | 4.29 | 4.99 | 5.64 |
| 10 authors, 5 posts each | 3.55 | 5.14 | 10 | – |
| Text in the title | 1.12 | 3.36 | 2.72 | 4.10 |
| Create | 3.28 | 5.79 | 4.84 | 6.71 |
| Update | 3.38 | 5.77 | 9.16 | 6.26 |

| | Stingray | Directus | Payload | Strapi |
| --- | ---: | ---: | ---: | ---: |
| Start on SQLite (ms) | 697 | 5,917 | 1,291 | 4,065 |
| Start on PostgreSQL (ms) | 1,341 | 6,989 | 1,499 | 4,691 |
| Memory on SQLite, idle / after the load (MB) | 86 / 326 | 266 / 318 | 117 / 246 | 223 / 395 |
| Memory on PostgreSQL, idle / after the load (MB) | 87 / 159 | 266 / 287 | 113 / 196 | 223 / 243 |

Before quoting a number:

- **Not to be compared with the other series:** the computer was slowing its processor down. By the check described below, 145 of the 234 measures were still taken with it more than 25% below its best pace after three tries. What counts is how the four compare.
- **SQLite and PostgreSQL were measured one after the other**, not in turn: small differences between the two may come from the computer.
- **Stingray was corrected along the way:** two complete series, with Stingray already first everywhere, showed that it used more memory on SQLite than 0.4.0. It was fixed before the release and all four were measured again; on PostgreSQL once only, since the last correction concerns SQLite alone. The others were not given the same chance.
- **After the load on SQLite, Payload and Directus hold less memory** than Stingray.
- With 10,000 records hardly anything is slow, so what 0.5.0 brings for slow questions and combined filters does not show here: see [the shapes](#did-a-change-make-another-question-slower).

## How it is made fair

- **The same data:** 100 authors, 200 tags, posts with about 1 KB of text, one author and three tags each. No chance involved: every run makes the same records.
- **The same start:** up to 100,000 records, each round starts again from a copy of the data, so what one round creates does not weigh on the next. Above that, the records added are less than 5%.
- **The same patience:** 60 seconds for an answer. A system that goes over twice counts as giving none. Questions that take more than 2.5 seconds are asked one at a time.
- **The same questions**, through each system's REST API with an API key or static token, asking for the same fields.
- **The same answers:** `check` compares every system with the expected records. A system that answers something else is not measured.
- **The same indexes:** `slug`, `published`, and `category` with `published`. Directus makes none on relations, so they are added; the others make their own.
- **The same Node** (26.15.1, the one Directus 12 asks for), in production mode.
- **No answers from a cache:** Stingray's is off, as Directus's is by default.
- **No extra work for anyone:** no revisions, drafts, activity log or line in the log for every request.
- **Directus without its pressure limiter**, which answers 503 when the server is busy: refusals would count as answers.
- **One system at a time**, in a different order each round, with a warm-up. The load comes from a separate process. A fixed calculation before and after each measure shows when the computer itself was slower: the measure is then repeated, up to three times (once, if it takes more than 20 seconds).

Sanity is not here: it is a hosted service, and [its terms](https://www.sanity.io/legal/tos) (1.5 g) do not allow benchmarking.

Computer: Intel Core Ultra 9 185H, 32 GB, Windows 11, on mains power, in "Best performance" mode. In "Best power efficiency" the same calculation took almost twice as long, and less steadily: check that first.

## Did a change make another question slower?

`shapes.mjs` asks 32 forms of question to two or more versions of Stingray in turn, on the same records, and ends with an error when the last one is slower than the first or answers differently:

```sh
npm run build:server
node benchmarks/shapes.mjs 0.4.0 .
```

`.` is the code here. With `BENCH_POSTGRES=postgres://…` it does the same on PostgreSQL. Run it before and after touching how records are looked for, and add the form you are making faster.

## Run it

With Node 26 or later, from the root of the repository:

```bash
node benchmarks/run.mjs install        # into benchmarks/.work, or BENCH_DIR
node benchmarks/run.mjs seed 1000000   # empties and fills the databases; 10 million records need about 70 GB
node benchmarks/run.mjs check
node benchmarks/run.mjs measure 3      # three rounds, about 20 minutes: writes results/1000000.json
ONLY=stingray node benchmarks/run.mjs stingray cache text                         # its options, on the same data
ONLY=stingray RESULT=1000000-cached node benchmarks/run.mjs measure 3
ONLY=stingray node benchmarks/run.mjs stingray                                    # neither
ONLY=stingray RESULT=1000000-plain TESTS=contains,create,update node benchmarks/run.mjs measure 3
node benchmarks/report.mjs en          # the PDF (it for Italian), from all the results (npm install first, for the fonts)
```

On PostgreSQL, the same commands with the address of a server used for nothing else: `seed` empties the databases `bench_stingray`, `bench_directus`, `bench_payload` and `bench_strapi`.

```bash
export BENCH_POSTGRES=postgres://postgres@127.0.0.1:5432
node benchmarks/run.mjs seed 1000000
node benchmarks/run.mjs check
RESULT=postgres-1000000 node benchmarks/run.mjs measure 3
node benchmarks/report-postgres.mjs en
node benchmarks/report-10000.mjs en     # the one on both databases, from results/{sqlite,postgres}-0.5.0-10000.json
```

An interrupted `measure` goes on from the rounds already done. `ONLY=stingray,strapi` picks the systems, `TESTS=byId,contains` the questions, `RESULT=name` names the file. Each system is described in one file of [systems/](systems/): corrections that make one of them faster are welcome.
