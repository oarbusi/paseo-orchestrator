<!--
Distilled from the Flutter website's `write-technical-docs` agent skill
(https://github.com/flutter/website/tree/main/.agents/skills/write-technical-docs),
which is based on the Google developer documentation style guide (https://developers.google.com/style).
Both are licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Adapted for internal
design docs and scopes: "we" means the authoring team, and contractions are fine.
-->

# Google developer style, condensed for design docs

Apply these rules to prose. The writing guide (`writing-guide.md`) wins when the two disagree.

## Voice and stance

- Use active voice and name the actor: "The poller sends a request", not "A request is sent".
- Use present tense for how things work: "The command returns a list", not "will return".
  Use future tense only for work that the doc proposes.
- Use "we" for the authoring team or the team asked to do the work. Address the reader as "you" when you ask them for something.
- Keep a conversational, professional tone. Contractions are fine. No exclamation points or filler enthusiasm.
- Don't anthropomorphize software: code doesn't "want", "think" or "know". A function returns or produces.

## Clarity

- Lead each paragraph with its main point. Prefer short, direct sentences with one idea each.
- Put purpose and conditions before instructions: "To deploy the app, run…", "If the build fails, check…".
- Cut empty intensifiers and time-bound words: simply, just, easy, quick, currently, at this time, please, in order to, note that.
- Define an acronym the first time you use it, unless every reader knows it.
- Use one term for one thing, and keep it the same throughout.

## Formatting

- Use sentence case for titles and headings: "Set up the poller", not "Set Up The Poller".
- Use code font for code, identifiers, file names, paths, commands, flags and literal values.
- Use bold only for UI element names, and sparingly for the one phrase a skimming reader must not miss.
- Use the serial (Oxford) comma: "buttons, links, and menus".
- Use descriptive link text that names the destination. Never "click here", "here", "this" or "read more".
- Write "and", not "&", outside code and UI labels.
- Write unambiguous dates: "January 5, 2026" or "2026-01-05", never "01/05/26".
- Use numerals for numbers 10 and above, and for any measured quantity with a unit.

## Lists and tables

- Numbered lists for sequences or ranked items; bulleted lists for unordered items; tables for items compared across the same attributes.
- Introduce every list with a lead-in sentence.
- Keep list items grammatically parallel: all start with a verb, or all are noun phrases.
- Don't nest lists more than one level deep.

## Content

- Write for a global audience: avoid idioms, cultural references and jokes that don't translate.
- Use inclusive terms: allowlist/blocklist, primary/replica, placeholder.
- Say whether a number is measured or estimated, and link its source.
