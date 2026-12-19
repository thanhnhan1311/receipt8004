// Who built Receipt8004 and where to reach them. Shown in the footer.
export const TEAM = {
  name: "0xtuananh",
  github: "https://github.com/thanhnhan1311",
  x: "https://x.com/tuananh_web3",
  telegram: "https://t.me/tuananh_web3",
  // Discord has no public profile URL for a username, so it is shown as text.
  discord: "0xtuananh",
};

/** Contact entries in display order: [label, url or null, text]. */
export const teamLinks = () => [
  ["X", TEAM.x, "@tuananh_web3"],
  ["Telegram", TEAM.telegram, "@tuananh_web3"],
  ["Discord", null, TEAM.discord],
  ["GitHub", TEAM.github, "thanhnhan1311"],
];
