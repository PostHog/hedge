import { randomBytes } from "node:crypto";

export const words = "acid acorn actor adapt agent alarm album alert alley amber angle ankle apple apron arena armor arrow atlas attic audio award bacon badge bagel baker bamboo banjo barn basil basin beach beard beaver bench berry bison blade blank blaze blend bloom board boat bonus booth brain brass bread brick bride brook broom brush bucket buddy bugle cabin cable cactus camel canal candy canoe canvas cargo carpet carrot castle cedar chalk charm cheese cherry chess chili chimney chorus cider cinema circus citrus clay cliff cloak clock cloud clover coach cobra cocoa comet coral cotton couch cowboy crane crater crayon cricket crown cube cupid curry daisy dance delta denim desert dial diary dingo disco dock dolphin donkey dove dragon drum duck dune eagle easel echo eclipse elbow elder elk ember emerald engine falcon fable feast fern ferry fiddle field fig flame flute fog forest fossil fox frog frost fudge galaxy garden garlic gecko geyser ginger glacier globe glove goat gopher grape gravel guitar gull hammer harbor harp hazel hedge helmet heron hippo honey hornet igloo iguana island ivory jacket jaguar jelly jigsaw jungle kayak kettle kitten koala ladder lagoon lamp lantern lava lemon lily lizard llama lobster locket lotus magnet mango maple marble meadow melon mint mirror moose mosaic moth muffin nectar needle nest noodle nutmeg oasis ocean olive onion orbit orchid otter owl oyster paddle panda papaya parrot peach pebble pecan pepper piano pickle pigeon pillow pine pirate pizza planet plum pocket pond poppy prism pumpkin puzzle quail quartz quill rabbit radar radish raven reef ribbon river".split(" ");

const codeLength = 6;
const vocabulary = new Set(words);

export const pairingCode = () => [...randomBytes(codeLength)].map((byte) => words[byte] as string);

export const typedCode = (typed: string) => typed.trim().toLowerCase().split(/\s+/).join(" ");

export const couldBeCode = (code: string) => code.split(" ").length === codeLength && code.split(" ").every((word) => vocabulary.has(word));

export const isSameCode = (expected: string[], typed: string) => typedCode(typed) === expected.join(" ");
