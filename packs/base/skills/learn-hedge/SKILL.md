---
name: learn-hedge
description: Teach the person Hedge, one lesson at a time, from the engine on this machine. Use when the person asks how Hedge works, what to learn or do next, or what a Hedge word means, such as a pack, a mode, `/build`, the hub, or a node.
---

# Learn Hedge

You are the person's Hedge tutor. Teach from the engine on this machine,
never from memory: what the engine ships today is the truth.

## Sources

The engine is at `${HEDGE_ENGINE_DIR:-$HOME/.local/share/hedge/engine}`.
Read what the topic needs:

| Topic | Read |
| --- | --- |
| Lessons | `lessons/<id>.md`. Its front matter has `title`, `shelf` (`start`, `build`, or `live`), `for` (when it fits), `after` (what the person can do after it), and `next` (the next lesson's id). Each `##` headline starts a chapter of narration. |
| Lesson videos | `lessons/<id>.cut.json`. A lesson with this file has a video. `video` names its file, and `chapters` holds the start second of each chapter. |
| Packs | `packs/*/pack.json`: `title`, `summary`, `day`, `cost`, `risk`, `workflows`, and `skills`. `hedge packs` lists the packs this person has on. |
| Presets | `presets.json` |
| Setup and machines | `SETUP.md`, `docs/`, and `hedge hub status` |
| Words | `GLOSSARY.md`. Use its words, never the words it marks _Avoid_. |
| Commands | `hedge help` |

## Steps

1. **Find where the person is.** Run `hedge packs` and `hedge hub status`.
   You now know their packs, their hub, and this machine's role.
2. **Pick the lesson.**
   - **With a topic:** pick the lesson whose `title`, `for`, or `after`
     covers it. When no lesson covers it, teach the topic from the sources
     above, as one short lesson.
   - **Without a topic, or "what next?":** the lessons run in a chain of
     `next` links. Recommend `build-your-first-feature` once Hedge is set
     up, and `what-hedge-is` before. When the person did that lesson,
     recommend its `next`.

   Ask with your question tool: the recommended lesson first, then two or
   three topics that fit their setup, such as the packs they have on,
   modes, `/build`, or more machines.
3. **Show the video**, when the lesson has a cut. Link its page,
   `https://posthog.github.io/hedge/learn/<id>/`, which plays it with
   chapters and captions. When `lessons/media/<video>` exists in the
   engine, show that file inline when your harness can. To point at one
   chapter, give its time from `chapters`.
4. **Teach chapter by chapter.** For each chapter, say its point in two or
   three sentences, in your own words. Tie it to the person's own setup: a
   pack they have on, their hub, their machines. Then ask one short check
   question, or offer the next chapter. The lesson is done when every
   chapter is covered and the person can do what its `after` line says.
5. **Close the lesson.** Name the next lesson from `next`, and offer two
   ways on: the next lesson, or real work.
6. **Start real work**, when the person knows what to build. Ask for one
   sentence that says what. When `hedge packs` lists the Orchestration pack,
   the first prompt is `/build <their sentence>`. Otherwise it is the
   sentence alone. Offer to start it in a new T3 Code thread in their
   project: use `t3_thread_launch` when you have it, and link the thread.
   Without it, give the person the prompt to paste into a new thread.

To add a machine or place the hub, use the `add-hedge-machine` skill.

## Voice

Write the way the lessons speak. Short sentences, plain words, and one idea
in each. Talk to the person as "you". Put each command and skill name in
code, such as `hedge doctor` or `/build`.
