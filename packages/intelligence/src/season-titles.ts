/**
 * Plain titles for the stretches of the timeline, several for each theme so that two cycles of one member do not read the
 * same. Keys are those of `SEASON_MAPPING`; the first title is that theme's own. Where a stretch may show is said in its
 * body (`SEASON_FOCUS`), not added to the title. Drafts for editorial review.
 */
export const SEASON_TITLES: Readonly<Record<string, readonly string[]>> = {
  "jupiter:harmonious": ["doors are easier to open", "a little more room to try", "good moments to say yes", "something is willing to grow", "an opening worth a first step", "wider horizons come within reach"],
  "jupiter:challenging": ["check the plan before promising more", "big hopes meet real limits", "enthusiasm may outrun the hours", "choose which yes you mean", "more on offer than fits", "size the idea before taking it"],
  "jupiter:blending": ["a new chapter is taking shape", "a fresh round gets under way", "the first pages of something larger", "an idea asks for more space", "seeds worth noticing early", "your next stretch of growth begins"],
  "saturn:harmonious": ["patient effort is paying off", "the groundwork starts to hold", "slow results become visible", "a good spell for finishing", "what you practised now helps", "discipline feels lighter than before"],
  "saturn:challenging": ["time to look at what is not working", "limits make themselves felt", "an honest look at your load", "what is worth carrying on", "the weak spots show themselves", "duties ask to be weighed again"],
  "saturn:blending": ["laying the foundations", "setting terms you can live with", "a serious start on something lasting", "deciding what to be responsible for", "the frame goes up first", "getting the basics properly in place"],
  "uranus:harmonious": ["change feels welcome", "fresh options turn up", "room to try another way", "a lighter hold on habit", "surprises that work in your favour", "an easy moment to experiment"],
  "uranus:challenging": ["old routines may need shaking up", "plans refuse to sit still", "restlessness asks to be heard", "the usual way starts to chafe", "sudden turns test your footing", "something wants more freedom"],
  "uranus:blending": ["a change is taking shape", "a new streak wakes up", "you may surprise yourself", "an unfamiliar pull towards different", "the ground begins to move", "a break from the old pattern"],
  "neptune:harmonious": ["a softer spell for imagination", "inspiration comes more easily", "space for art and quiet thought", "a gentle pull towards meaning", "kindness flows with less effort", "daydreams worth writing down"],
  "neptune:challenging": ["clarity may come and go", "edges feel blurred for now", "check the facts behind the feeling", "a hazy patch for decisions", "hopes and facts drift apart", "tiredness can cloud the picture"],
  "neptune:blending": ["sensitivity runs high", "the outer layer feels thinner", "moods arrive from all sides", "a dreamier sense of yourself", "old certainties soften a little", "tenderness close to the surface"],
  "pluto:harmonious": ["deep work can move forward", "focus reaches further than usual", "a strong current behind your effort", "quiet power for a real change", "getting to the root of it", "commitment comes with less strain"],
  "pluto:challenging": ["clear out what has run its course", "pressure shows what must give", "a grip worth loosening", "what drains you gets harder to ignore", "a test of what you control", "something old resists being let go"],
  "pluto:blending": ["something is changing its shape", "a slow turn at the centre", "an older self is being shed", "what matters is being sorted", "a thorough remaking is under way", "the deeper question comes forward"],
  "chiron:harmonious": ["a good spell for mending", "an old hurt gets easier to hold", "repair comes within reach", "what you learned can help someone", "a kinder view of a flaw", "making peace with a sore point"],
  "chiron:challenging": ["an old worry comes up to be faced", "a familiar doubt speaks again", "where confidence still feels thin", "an old doubt is easy to stir", "self-criticism may get louder", "an unfinished feeling asks for attention"],
  "chiron:blending": ["an old sore spot asks for care", "a tender subject returns", "something sensitive wants gentle handling", "the past touches the present", "meeting a weak point honestly", "care for the part that flinches"],
  "node:harmonious": ["your course feels clearer", "the next step looks more natural", "helpful company along the way", "what you want lines up", "a nudge in a good direction", "moving with your own grain"],
  "node:challenging": ["time to choose between old and new", "familiar roles start to pinch", "comfort and progress pull apart", "a fork in the usual road", "old habits argue for staying", "what you have outgrown shows"],
  "node:blending": ["a new direction is opening", "chances point somewhere different", "a turn in what you follow", "new people and new aims", "the compass is being reset", "something keeps calling you onward"],
  "progressed_moon:harmonious": ["settling into what you need", "comfort is easier to find", "your days fit you better", "an easier rhythm at home", "feelings find a natural place", "rest and company come more readily"],
  "progressed_moon:challenging": ["old comforts may not fit", "needs are shifting under you", "what soothed before falls short", "an unsettled patch of feeling", "home habits want rethinking", "a mismatch between mood and routine"],
  "progressed_moon:blending": ["what you need is changing", "a new emotional rhythm begins", "fresh ideas of what comforts", "your inner weather turns over", "a different kind of belonging", "private priorities move around"],
};
