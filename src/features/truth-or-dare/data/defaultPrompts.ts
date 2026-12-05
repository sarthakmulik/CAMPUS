import type { TdCategory, TdCategoryId, TdPrompt } from '../types'

export const TD_CATEGORIES: TdCategory[] = [
  {
    id: 'funny_casual',
    title: 'Funny & Casual',
    subtitle: 'Light-hearted laughs & icebreakers',
    emoji: '😄',
    accent: '#f59e0b',
  },
  {
    id: 'friends_friendship',
    title: 'Friends & Friendship',
    subtitle: 'Inside jokes & squad loyalty',
    emoji: '🤝',
    accent: '#fb923c',
  },
  {
    id: 'crush_romance',
    title: 'Crush & Romance',
    subtitle: 'Campus crushes & tea',
    emoji: '💘',
    accent: '#ec4899',
  },
  {
    id: 'college_edition',
    title: 'College Edition',
    subtitle: 'Hostel, lectures & fest chaos',
    emoji: '🎓',
    accent: '#38bdf8',
  },
  {
    id: 'bold_spicy',
    title: 'Bold & Spicy',
    subtitle: 'High-stakes dares & fearless truths',
    emoji: '🔥',
    accent: '#ef4444',
  },
]

export const TD_CATEGORY_MAP: Record<TdCategoryId, TdCategory> = TD_CATEGORIES.reduce(
  (acc, item) => {
    acc[item.id] = item
    return acc
  },
  {} as Record<TdCategoryId, TdCategory>,
)

type PromptSeed = Omit<TdPrompt, 'id'>

const SEEDS: PromptSeed[] = [
  // ---- FUNNY & CASUAL ----
  { categoryId: 'funny_casual', type: 'truth', difficulty: 'easy', text: 'What is the weirdest Google search still sitting in your recent history?' },
  { categoryId: 'funny_casual', type: 'truth', difficulty: 'easy', text: 'What is a food combination you secretly love that other people judge?' },
  { categoryId: 'funny_casual', type: 'truth', difficulty: 'easy', text: 'Have you ever waved back at someone who was definitely waving at a person behind you?' },
  { categoryId: 'funny_casual', type: 'truth', difficulty: 'medium', text: 'What is the funniest lie you told to get out of plans?' },
  { categoryId: 'funny_casual', type: 'truth', difficulty: 'medium', text: 'Which song on your playlist would embarrass you if it blasted at full volume right now?' },
  { categoryId: 'funny_casual', type: 'truth', difficulty: 'hard', text: 'Read out loud the last voice note transcript or search query on your phone.' },
  { categoryId: 'funny_casual', type: 'dare', difficulty: 'easy', text: 'Do a dramatic 10-second slow-motion walk across the room as if you are in a movie trailer.' },
  { categoryId: 'funny_casual', type: 'dare', difficulty: 'easy', text: 'Talk in a movie-trailer announcer voice until your next turn starts.' },
  { categoryId: 'funny_casual', type: 'dare', difficulty: 'easy', text: 'Hold a completely straight face for 20 seconds while everyone tries to make you laugh.' },
  { categoryId: 'funny_casual', type: 'dare', difficulty: 'medium', text: 'Act out your favorite meme or reel without speaking while the group guesses it.' },
  { categoryId: 'funny_casual', type: 'dare', difficulty: 'medium', text: 'Balance a spoon, pen, or bottle cap on your nose or forehead for 15 seconds.' },
  { categoryId: 'funny_casual', type: 'dare', difficulty: 'hard', text: 'Let the person sitting opposite pick an emoji and you must improvise a 15-second commercial for it.' },

  // ---- FRIENDS & FRIENDSHIP ----
  { categoryId: 'friends_friendship', type: 'truth', difficulty: 'easy', text: 'Who in this circle would survive longest on a deserted island, and why?' },
  { categoryId: 'friends_friendship', type: 'truth', difficulty: 'easy', text: 'What was your very first impression of the person who spun the bottle?' },
  { categoryId: 'friends_friendship', type: 'truth', difficulty: 'easy', text: 'Which friend here takes the longest to reply to simple group texts?' },
  { categoryId: 'friends_friendship', type: 'truth', difficulty: 'medium', text: 'If you had to swap phones with one player here for a day, who would you trust most?' },
  { categoryId: 'friends_friendship', type: 'truth', difficulty: 'medium', text: 'What is a genuinely nice thing someone in this room did for you that you never thanked them enough for?' },
  { categoryId: 'friends_friendship', type: 'truth', difficulty: 'hard', text: 'Who here would be the worst roommate, and what habit gives them away?' },
  { categoryId: 'friends_friendship', type: 'dare', difficulty: 'easy', text: 'Give the player to your left a sincere 10-second hype speech like a sports coach.' },
  { categoryId: 'friends_friendship', type: 'dare', difficulty: 'easy', text: 'Do a custom secret handshake with the spinner on the spot.' },
  { categoryId: 'friends_friendship', type: 'dare', difficulty: 'medium', text: 'Do your best impression of another player at the table until everyone identifies who it is.' },
  { categoryId: 'friends_friendship', type: 'dare', difficulty: 'medium', text: 'Let the spinner write a 1-word nickname on your hand or status quote for the rest of the game.' },
  { categoryId: 'friends_friendship', type: 'dare', difficulty: 'hard', text: 'Show the group the funniest selfie in your camera roll from the past 30 days.' },

  // ---- CRUSH & ROMANCE ----
  { categoryId: 'crush_romance', type: 'truth', difficulty: 'easy', text: 'What is an instant green flag that catches your attention right away?' },
  { categoryId: 'crush_romance', type: 'truth', difficulty: 'easy', text: 'What is your biggest crush story from school or college?' },
  { categoryId: 'crush_romance', type: 'truth', difficulty: 'easy', text: 'Would you ever make the first move or wait for a clear hint?' },
  { categoryId: 'crush_romance', type: 'truth', difficulty: 'medium', text: 'What is the smoothest — or most awkward — pickup line you have ever heard or used?' },
  { categoryId: 'crush_romance', type: 'truth', difficulty: 'medium', text: 'Have you ever re-read someone’s old chat messages just to smile?' },
  { categoryId: 'crush_romance', type: 'truth', difficulty: 'hard', text: 'Describe your current crush (or dream type) in 3 adjectives without naming anyone.' },
  { categoryId: 'crush_romance', type: 'dare', difficulty: 'easy', text: 'Deliver your cheesiest Bollywood or rom-com dialogue with full eye contact to a random object.' },
  { categoryId: 'crush_romance', type: 'dare', difficulty: 'easy', text: 'Give a heartfelt compliment to the player sitting directly across from you.' },
  { categoryId: 'crush_romance', type: 'dare', difficulty: 'medium', text: 'Sing two lines of your favorite romantic track dramatically to the bottle.' },
  { categoryId: 'crush_romance', type: 'dare', difficulty: 'medium', text: 'Write the initials of a celebrity or campus crush on a scrap or say them backwards.' },
  { categoryId: 'crush_romance', type: 'dare', difficulty: 'hard', text: 'Compose and read aloud a 3-sentence ultra-dramatic confession text (without actually sending it).' },

  // ---- COLLEGE EDITION ----
  { categoryId: 'college_edition', type: 'truth', difficulty: 'easy', text: 'What is your most creative excuse for missing an 8 AM lecture?' },
  { categoryId: 'college_edition', type: 'truth', difficulty: 'easy', text: 'Where is your favorite secret spot on campus to chill or cram?' },
  { categoryId: 'college_edition', type: 'truth', difficulty: 'easy', text: 'Have you ever nodded seriously in class when you understood 0% of the slide?' },
  { categoryId: 'college_edition', type: 'truth', difficulty: 'medium', text: 'What is the wildest hostel, canteen, or college fest story you witnessed?' },
  { categoryId: 'college_edition', type: 'truth', difficulty: 'medium', text: 'How close have you ever cut an assignment submission before the deadline?' },
  { categoryId: 'college_edition', type: 'truth', difficulty: 'hard', text: 'Confess the funniest rule you broke on campus without getting caught.' },
  { categoryId: 'college_edition', type: 'dare', difficulty: 'easy', text: 'Do a 15-second victory chant as if your college just won the annual fest trophy.' },
  { categoryId: 'college_edition', type: 'dare', difficulty: 'easy', text: 'Give a 20-second TED Talk explaining why attendance percentages should be optional.' },
  { categoryId: 'college_edition', type: 'dare', difficulty: 'medium', text: 'Do 10 clean push-ups or squats right now while counting out loud like a drill sergeant.' },
  { categoryId: 'college_edition', type: 'dare', difficulty: 'medium', text: 'Act out cramming for finals at 3 AM in complete panic using only silent gestures.' },
  { categoryId: 'college_edition', type: 'dare', difficulty: 'hard', text: 'Improvise a 20-second viva answer on a completely ridiculous topic chosen by the group.' },

  // ---- BOLD & SPICY ----
  { categoryId: 'bold_spicy', type: 'truth', difficulty: 'easy', text: 'What is an unpopular opinion you will genuinely defend no matter who disagrees?' },
  { categoryId: 'bold_spicy', type: 'truth', difficulty: 'easy', text: 'What is the bravest spontaneous decision you made this year?' },
  { categoryId: 'bold_spicy', type: 'truth', difficulty: 'medium', text: 'Have you ever ghosted someone and later bumped into them in person?' },
  { categoryId: 'bold_spicy', type: 'truth', difficulty: 'medium', text: 'What secret talent or guilty pleasure nobody in this circle knows about?' },
  { categoryId: 'bold_spicy', type: 'truth', difficulty: 'hard', text: 'If you had to answer honestly: what is one risk you regret NOT taking?' },
  { categoryId: 'bold_spicy', type: 'truth', difficulty: 'hard', text: 'Which player here has the biggest poker face when hiding something?' },
  { categoryId: 'bold_spicy', type: 'dare', difficulty: 'easy', text: 'Trade seats or swap one visible accessory (ring/watch/cap) with the spinner for two rounds.' },
  { categoryId: 'bold_spicy', type: 'dare', difficulty: 'medium', text: 'Let the table decide your next selfie pose and hold it for a group laugh.' },
  { categoryId: 'bold_spicy', type: 'dare', difficulty: 'medium', text: 'Hold a 25-second wall sit or plank while reciting the alphabet backwards as far as you can.' },
  { categoryId: 'bold_spicy', type: 'dare', difficulty: 'hard', text: 'Speak only in questions for the next two full rounds — slip up and you owe a mini-dare!' },
  { categoryId: 'bold_spicy', type: 'dare', difficulty: 'hard', text: 'Let the spinner craft a hilarious but harmless 5-word bio phrase you must recite dramatically.' },
]

export const DEFAULT_TD_PROMPTS: TdPrompt[] = SEEDS.map((item, idx) => ({
  id: `sys_${item.categoryId}_${item.type}_${idx + 1}`,
  ...item,
}))
