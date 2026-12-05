/**
 * Unicode emoji for the composer: a bundled dataset, keyword search, and
 * caret insertion. Emoji are plain text — they travel in the message body,
 * so there is no backend, storage, or rendering work behind this module.
 */

import { readStorageItem } from "@/lib/browser-storage";

export type EmojiEntry = { char: string; name: string; keywords: string };
export type EmojiCategory = { id: string; label: string; emojis: EmojiEntry[] };

const e = (char: string, name: string, keywords: string): EmojiEntry => ({ char, name, keywords });

export const EMOJI_CATEGORIES: EmojiCategory[] = [
  { id: "smileys", label: "Smileys & emotion", emojis: [
    e("😀", "grinning face", "happy smile grin"), e("😄", "smile with open mouth", "happy joy laugh"),
    e("😂", "face with tears of joy", "lol laugh cry funny"), e("🤣", "rolling on the floor laughing", "rofl lol"),
    e("😊", "smiling face", "blush happy warm"), e("😍", "heart eyes", "love adore crush"),
    e("😘", "blowing a kiss", "kiss love xoxo"), e("😎", "sunglasses face", "cool confident"),
    e("🤩", "star-struck", "wow excited fan"), e("🥳", "partying face", "party celebrate birthday"),
    e("😏", "smirking face", "smug sly"), e("😌", "relieved face", "calm content"),
    e("😴", "sleeping face", "sleep tired zzz"), e("🤤", "drooling face", "yum hungry"),
    e("😋", "savouring food", "yum tasty delicious"), e("🤔", "thinking face", "hmm think curious"),
    e("🤨", "raised eyebrow", "suspicious sceptical"), e("😐", "neutral face", "meh blank"),
    e("🙄", "rolling eyes", "annoyed whatever"), e("😬", "grimacing face", "awkward oops"),
    e("😅", "sweat smile", "relief nervous laugh"), e("😆", "laughing closed eyes", "haha xd"),
    e("😉", "winking face", "wink flirt joke"), e("🙃", "upside-down face", "silly sarcasm"),
    e("🥹", "holding back tears", "moved touched grateful"), e("🥺", "pleading face", "puppy eyes please"),
    e("😢", "crying face", "sad tear"), e("😭", "loudly crying", "sob sad bawling"),
    e("😱", "screaming face", "shock scared omg"), e("😳", "flushed face", "embarrassed shy"),
    e("🥵", "hot face", "heat sweaty"), e("🥶", "cold face", "freezing winter"),
    e("🤯", "exploding head", "mind blown shock"), e("😇", "smiling halo", "angel innocent"),
    e("🤠", "cowboy face", "yeehaw western"), e("🥸", "disguised face", "incognito moustache"),
    e("🤥", "lying face", "pinocchio lie"), e("🤫", "shushing face", "quiet secret"),
    e("🤭", "hand over mouth", "oops giggle"), e("🫠", "melting face", "hot overwhelmed"),
    e("😈", "smiling horns", "devil mischief"), e("💀", "skull", "dead dying funny"),
    e("👻", "ghost", "halloween boo spooky"), e("🤖", "robot", "bot ai beep"),
    e("💩", "pile of poo", "poop crap"), e("❤️", "red heart", "love heart"),
    e("🧡", "orange heart", "love heart"), e("💛", "yellow heart", "love heart"),
    e("💚", "green heart", "love heart"), e("💙", "blue heart", "love heart"),
    e("💜", "purple heart", "love heart"), e("🖤", "black heart", "love dark heart"),
    e("🤍", "white heart", "love pure heart"), e("💔", "broken heart", "heartbreak sad"),
    e("💯", "hundred points", "100 perfect score"), e("💢", "anger symbol", "angry mad"),
    e("💥", "collision", "boom bang crash"), e("💫", "dizzy", "star sparkle"),
    e("💬", "speech balloon", "chat comment talk"), e("👀", "eyes", "look watching 👀"),
  ] },
  { id: "people", label: "People & gestures", emojis: [
    e("👋", "waving hand", "hello hi bye wave"), e("🙋", "raising hand", "question volunteer me"),
    e("✋", "raised hand", "stop high five"), e("👌", "ok hand", "ok perfect"),
    e("🤌", "pinched fingers", "italian gesture"), e("✌️", "victory hand", "peace v two"),
    e("🤞", "crossed fingers", "luck hope wish"), e("🫰", "hand with index finger and thumb crossed", "mini heart money"),
    e("🤟", "love-you gesture", "ily rock"), e("🤙", "call me hand", "shaka hang loose"),
    e("👈", "point left", "left this way"), e("👉", "point right", "right this way"),
    e("👆", "point up", "up this above"), e("👇", "point down", "down below"),
    e("☝️", "index pointing up", "one up"), e("👍", "thumbs up", "like yes agree good"),
    e("👎", "thumbs down", "no dislike bad"), e("✊", "raised fist", "power protest"),
    e("👊", "fist bump", "punch brofist"), e("👏", "clapping hands", "applause bravo well done"),
    e("🙌", "raising hands", "celebrate praise hooray"), e("👐", "open hands", "hug jazz hands"),
    e("🤲", "palms together", "prayer offering"), e("🤝", "handshake", "deal agree partnership"),
    e("🙏", "folded hands", "please thanks pray hope"), e("💪", "flexed biceps", "strong muscle gym"),
    e("🧠", "brain", "smart think mind"), e("👤", "bust in silhouette", "person user"),
    e("👥", "busts in silhouette", "team people group"), e("🧑‍💻", "technologist", "developer coder computer"),
    e("👩‍💻", "woman technologist", "developer coder"), e("👨‍💻", "man technologist", "developer coder"),
    e("🎓", "graduation cap", "graduate school student"), e("🧑‍🏫", "teacher", "class school professor"),
    e("👋🏻", "waving hand light", "hello wave"), e("🫶", "heart hands", "love care"),
    e("🫡", "saluting face", "respect yes sir o7"), e("🤦", "facepalm", "facepalm oops doh"),
    e("🤷", "shrugging", "dunno whatever shrug"), e("🙇", "bowing", "sorry respect bow"),
    e("💃", "dancing woman", "dance party"), e("🕺", "dancing man", "dance disco"),
    e("🏃", "running", "run hurry exercise"), e("🧘", "lotus position", "yoga meditate calm"),
  ] },
  { id: "animals", label: "Animals & nature", emojis: [
    e("🐶", "dog face", "dog puppy pet"), e("🐱", "cat face", "cat kitten pet"),
    e("🐭", "mouse face", "mouse"), e("🐹", "hamster", "hamster pet"),
    e("🐰", "rabbit face", "bunny rabbit easter"), e("🦊", "fox", "fox clever"),
    e("🐻", "bear", "bear"), e("🐼", "panda", "panda"),
    e("🐨", "koala", "koala australia"), e("🐯", "tiger face", "tiger"),
    e("🦁", "lion", "lion brave"), e("🐷", "pig face", "pig"),
    e("🐸", "frog", "frog"), e("🐵", "monkey face", "monkey"),
    e("🙈", "see-no-evil monkey", "monkey shy"), e("🐔", "chicken", "chicken hen"),
    e("🐧", "penguin", "penguin linux"), e("🐦", "bird", "bird"),
    e("🦉", "owl", "owl wise night"), e("🦄", "unicorn", "unicorn magic"),
    e("🐝", "bee", "bee busy"), e("🦋", "butterfly", "butterfly pretty"),
    e("🐢", "turtle", "turtle slow"), e("🐙", "octopus", "octopus"),
    e("🐠", "tropical fish", "fish"), e("🐳", "whale", "whale docker"),
    e("🦖", "t-rex", "dinosaur rex"), e("🐲", "dragon face", "dragon"),
    e("🌸", "cherry blossom", "flower spring pink"), e("🌻", "sunflower", "flower summer"),
    e("🌹", "rose", "flower love"), e("🍀", "four leaf clover", "luck lucky"),
    e("🌍", "earth globe", "world planet"), e("☀️", "sun", "sunny weather day"),
    e("🌙", "crescent moon", "night moon sleep"), e("⭐", "star", "star favourite"),
    e("🌟", "glowing star", "star shine"), e("⚡", "lightning", "bolt fast energy"),
    e("🔥", "fire", "lit hot popular flame"), e("🌈", "rainbow", "rainbow pride"),
    e("☔", "umbrella rain", "rain weather"), e("❄️", "snowflake", "snow winter cold"),
    e("🌊", "wave", "ocean sea surf"), e("🍄", "mushroom", "mushroom"),
  ] },
  { id: "food", label: "Food & drink", emojis: [
    e("🍎", "red apple", "apple fruit"), e("🍌", "banana", "banana fruit"),
    e("🍇", "grapes", "grapes fruit"), e("🍓", "strawberry", "berry fruit"),
    e("🍕", "pizza", "pizza slice food"), e("🍔", "burger", "hamburger food"),
    e("🌮", "taco", "taco mexican"), e("🌯", "burrito", "burrito wrap"),
    e("🍜", "ramen", "noodles soup steaming"), e("🍣", "sushi", "sushi japanese"),
    e("🍩", "doughnut", "donut sweet"), e("🍪", "cookie", "cookie biscuit"),
    e("🎂", "birthday cake", "cake birthday celebrate"), e("🍰", "cake slice", "cake dessert"),
    e("🍫", "chocolate", "chocolate sweet"), e("🍿", "popcorn", "movie popcorn"),
    e("🍟", "french fries", "fries chips"), e("🥗", "salad", "salad healthy green"),
    e("🥪", "sandwich", "sandwich lunch"), e("🍳", "cooking egg", "breakfast fried egg"),
    e("🧀", "cheese", "cheese wedge"), e("🥓", "bacon", "bacon breakfast"),
    e("☕", "coffee", "coffee tea hot drink"), e("🧋", "bubble tea", "boba tea"),
    e("🍺", "beer", "beer cheers drink"), e("🍷", "wine", "wine glass drink"),
    e("🥂", "clinking glasses", "cheers toast celebrate"), e("🍾", "champagne", "celebrate pop bottle"),
    e("🧃", "juice box", "juice drink"), e("🥤", "cup with straw", "soda drink"),
  ] },
  { id: "activities", label: "Activities & objects", emojis: [
    e("⚽", "soccer ball", "football sport"), e("🏀", "basketball", "sport ball"),
    e("🏈", "american football", "sport nfl"), e("⚾", "baseball", "sport ball"),
    e("🎾", "tennis", "sport ball"), e("🏆", "trophy", "win champion award"),
    e("🥇", "gold medal", "first winner medal"), e("🎯", "bullseye", "target goal dart"),
    e("🎮", "video game", "gaming controller xbox"), e("🎲", "dice", "game random board"),
    e("🎸", "guitar", "music rock"), e("🎵", "musical note", "music song"),
    e("🎶", "musical notes", "music songs"), e("🎤", "microphone", "sing karaoke mic"),
    e("🎧", "headphones", "music listen"), e("🎬", "clapper board", "movie film take"),
    e("🎨", "artist palette", "art paint design"), e("📚", "books", "read study library"),
    e("💻", "laptop", "computer code work"), e("📱", "phone", "mobile iphone"),
    e("💡", "light bulb", "idea bright"), e("🔧", "wrench", "fix tool settings"),
    e("🛠️", "hammer and wrench", "tools build fix"), e("⚙️", "gear", "settings config"),
    e("🐛", "bug", "bug insect error"), e("🚀", "rocket", "launch ship fast space"),
    e("✈️", "airplane", "travel flight"), e("🚗", "car", "drive travel"),
    e("🏠", "house", "home wfh"), e("🏢", "office building", "work office"),
    e("📅", "calendar", "date schedule plan"), e("⏰", "alarm clock", "time reminder morning"),
    e("📌", "pushpin", "pin note important"), e("📎", "paperclip", "attach clippy"),
    e("✂️", "scissors", "cut"), e("🔒", "lock", "private secure locked"),
    e("🔑", "key", "password access key"), e("💰", "money bag", "money rich"),
    e("💸", "money wings", "spend money fly"), e("📈", "chart up", "growth stocks trending"),
    e("📉", "chart down", "decline stocks"), e("✅", "check mark", "done yes tick complete"),
    e("❌", "cross mark", "no wrong delete"), e("⚠️", "warning", "alert caution"),
    e("🚧", "construction", "wip barrier work"), e("🔍", "magnifier", "search zoom find"),
    e("🎁", "gift", "present birthday surprise"), e("🎈", "balloon", "party celebrate"),
    e("🎉", "party popper", "celebrate tada party congrats"), e("✨", "sparkles", "magic new shiny"),
    e("🙌🏽", "raising hands medium", "celebrate praise"),
  ] },
  { id: "symbols", label: "Symbols", emojis: [
    e("❓", "question mark", "help question what"), e("❗", "exclamation", "important alert"),
    e("💤", "zzz", "sleep sleeping"), e("♻️", "recycle", "reuse green"),
    e("🔴", "red circle", "record dot stop"), e("🟢", "green circle", "online go dot"),
    e("🟡", "yellow circle", "away dot"), e("🔵", "blue circle", "dot"),
    e("➕", "plus", "add more"), e("➖", "minus", "remove less"),
    e("🔀", "shuffle", "random mix"), e("🔁", "repeat", "loop replay"),
    e("▶️", "play", "play start video"), e("⏸️", "pause", "pause hold"),
    e("⏹️", "stop", "stop square"), e("🔊", "speaker loud", "volume sound"),
    e("🔇", "muted speaker", "mute silent volume"), e("📢", "loudspeaker", "announce shout"),
    e("🔔", "bell", "notification reminder ring"), e("🔕", "muted bell", "silent notifications off"),
    e("💭", "thought balloon", "think dream"), e("🗨️", "speech bubble", "chat talk"),
    e("🏳️", "white flag", "surrender flag"), e("🚩", "red flag", "flag warning milestone"),
    e("🏁", "chequered flag", "finish race done"), e("🎌", "crossed flags", "celebrate"),
  ] },
];

const ALL = EMOJI_CATEGORIES.flatMap((category) => category.emojis);

/** Keyword/name search across every category. Empty query returns nothing. */
export function searchEmoji(query: string, limit = 64): EmojiEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return ALL.filter((entry) => entry.name.includes(needle) || entry.keywords.includes(needle)
    || entry.char === needle).slice(0, limit);
}

/**
 * Insert `emoji` over the selection, in UTF-16 units like the DOM reports
 * them. Null when the result would pass `maxLength` (the composer's limit),
 * so the caller can simply keep the current draft.
 */
export function insertAtCaret(value: string, start: number, end: number, emoji: string, maxLength = 4000):
  { value: string; caret: number } | null {
  const next = value.slice(0, start) + emoji + value.slice(end);
  if (next.length > maxLength) return null;
  return { value: next, caret: start + emoji.length };
}

const FREQUENT_KEY = "huddlecafe:emoji-frequent";

/** Most recent first, capped. Stored per browser, like a keyboard's recents. */
export function loadFrequentEmoji(): string[] {
  try {
    const parsed: unknown = JSON.parse(readStorageItem(localStorage, FREQUENT_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, 24) : [];
  } catch { return []; }
}

export function rememberFrequentEmoji(char: string): string[] {
  const next = [char, ...loadFrequentEmoji().filter((c) => c !== char)].slice(0, 24);
  try { localStorage.setItem(FREQUENT_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  return next;
}
