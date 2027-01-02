/**
 * US track video inventory checked for official YouTube channels and track-site players.
 * Official channels only. Fan uploads are left out.
 */
export type VideoClass = "per_race" | "full_day" | "previews_or_highlights" | "none" | "site_player";

export type TrackVideoInventory = {
  track: string;
  channelId: string | null;
  handle: string | null;
  videoClass: VideoClass;
  siteWatchUrl: string | null;
  siteProvider: string | null;
  licensingOnly: boolean;
  note: string;
};

export const US_RACE_VIDEO_INVENTORY: readonly TrackVideoInventory[] = [
  { track: "Los Alamitos", channelId: "UCzU39Vjjyv2_SXipboFPAsQ", handle: "@losalqh", videoClass: "full_day", siteWatchUrl: "https://www.losalamitos.com/", siteProvider: "track website", licensingOnly: false, note: "Official full-day live VODs for Quarter Horse and Thoroughbred nights and winter daytime cards." },
  { track: "Aqueduct", channelId: "UCxRmRUB3kX-X-_9YsNFhq3g", handle: "@TheNYRA", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "NYRA America's Day at the Races. Timestamp matching needs the track named in the title." },
  { track: "Belmont Park", channelId: "UCxRmRUB3kX-X-_9YsNFhq3g", handle: "@TheNYRA", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Same NYRA channel as Aqueduct and Saratoga." },
  { track: "Saratoga", channelId: "UCxRmRUB3kX-X-_9YsNFhq3g", handle: "@TheNYRA", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Same NYRA channel as Aqueduct and Belmont." },
  { track: "Gulfstream Park", channelId: "UCe3xqxd95jp8W6m_O93L-hg", handle: "@GulfstreamParkRacing", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Per-race replays." },
  { track: "Tampa Bay Downs", channelId: "UC283mFZQdF5R1N3-XErLcNg", handle: "@tampabaydowns7594", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Per-race replays and full-day streams." },
  { track: "Santa Anita Park", channelId: "UCwfDNxjL1VPZ8iFyAVUQqZA", handle: null, videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official channel posts previews and workouts, not race replays." },
  { track: "Del Mar", channelId: "UC7NsS9H61hQ51JLeaHHeivA", handle: "@delmarracing", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Stayblz TV live channel." },
  { track: "Keeneland", channelId: "UC5OHLkjF6EHBqEwgwG7ip2Q", handle: "@keenelandofficial", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Stayblz TV live channel." },
  { track: "Churchill Downs", channelId: "UCjtpY_CgDJ2GNdRzlXdmiGA", handle: "@KentuckyDerby", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official channel is replay and feature oriented." },
  { track: "Oaklawn Park", channelId: "UC57A1CdsDYQNwRCi7rwCESA", handle: "@OaklawnHotSprings", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Stakes replays and race-day shows." },
  { track: "Fair Grounds", channelId: "UCG_9e0cpeuNLWVloQvol_Kw", handle: "@fairgroundsnola", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Race-day shows; match only with a race number or chapters." },
  { track: "Laurel Park", channelId: "UCZPwm5nBXbeRLYA5QB1OZaQ", handle: "@MarylandRacing", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Maryland Racing per-race program titles." },
  { track: "Pimlico", channelId: "UCZPwm5nBXbeRLYA5QB1OZaQ", handle: "@MarylandRacing", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Same Maryland Racing channel." },
  { track: "Turfway Park", channelId: "UCXjr9zieU89FXoNK5Q3jeHw", handle: "@turfwayparkvideos", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Per-race program videos." },
  { track: "Turf Paradise", channelId: "UCy2EiiztigQlV5m23T8IJtA", handle: "@TurfParadiseArizona", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official channel is stakes and highlights; recent uploads are sparse." },
  { track: "Lone Star Park", channelId: "UCCFE0waoK25hBQJ9qdqRj-A", handle: "@LoneStarPark", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Stayblz TV live channel." },
  { track: "Remington Park", channelId: "UCZZ-MYlkxvYp1b7FGKhZr-A", handle: "@remingtonpark1174", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Stakes replays." },
  { track: "Prairie Meadows", channelId: "UCib1mm9TwPX1G-tc3EsVFoA", handle: "@PrairieMeadowsLiveRacing", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Full-day live broadcasts." },
  { track: "Canterbury Park", channelId: "UCbmRDQAke5nnEihWtAgZ8pg", handle: "@canterburypark", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Stayblz TV live channel." },
  { track: "Emerald Downs", channelId: "UCWO_eO7rvP4q_cMp-RAeS2g", handle: "@emeralddowns", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Stayblz TV live channel." },
  { track: "Finger Lakes", channelId: "UCrz1qpBkxIfPzgirQwLMgtw", handle: "@FingerLakesRacetrack", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Stayblz TV live channel." },
  { track: "Kentucky Downs", channelId: "UCG0_hb2Wn162aTByGP2dDlw", handle: "@kydownsracing", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Stayblz TV live channel." },
  { track: "Monmouth Park", channelId: "UCRM026djgG4bvetWOWsR1Og", handle: "@MonmouthPark", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Replay channel; live racing is not the YouTube source." },
  { track: "Parx Racing", channelId: "UCyw6y9RUXwdU6vQx9bILvHg", handle: "@OfficialParxRacing", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Replay channel." },
  { track: "Charles Town", channelId: "UCcngRn-eGTAgYLwtV5T9pkA", handle: "@racecharlestown5535", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Stakes replays." },
  { track: "Horseshoe Indianapolis", channelId: "UC2LuwLnkv3PGMnTqBgkNX2A", handle: "@HorseshoeIndianapolisRacing", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Per-race program videos." },
  { track: "Sam Houston Race Park", channelId: "UCB4LKkGLN0YwnOszaPzw0rQ", handle: "@samhoustonracepark6469", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Current posts are previews." },
  { track: "Hawthorne", channelId: "UCigsMHlfBE4ERlFFBJ5HfTA", handle: "@HawthorneRaceCourse", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Included for race-day uploads." },
  { track: "Ellis Park", channelId: "UCFFLRPAXAma3IVypzIj9gvQ", handle: "@EllisParkRacing", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Historical per-race live videos." },
  { track: "Golden Gate Fields", channelId: "UCP55Y2ZDvEXx4FAK2Tif7GA", handle: "@GoldenGateFields", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Historical per-race replays." },
  { track: "Delaware Park", channelId: "UCTgvWN_n-Qk0v5Qtebvq7Mw", handle: null, videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Replay channel." },
  { track: "Thistledown", channelId: "UCNhciVK31Coupj7VpFrQSZA", handle: "@thistledownracino", videoClass: "full_day", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Official channel streams live racing." },
  { track: "Grants Pass Downs", channelId: "UC6bg5rawedLpHYGMB8SZszg", handle: "@racingontherogue", videoClass: "per_race", siteWatchUrl: "https://racingontherogue.org/live-stream", siteProvider: "Wowza", licensingOnly: false, note: "YouTube has per-race replays. The live page is a Wowza player and is an outbound link only." },
  { track: "Wyoming Downs", channelId: "UCloGJKtSzBFf1nKsUw6Jhhw", handle: "@wyomingdowns307", videoClass: "full_day", siteWatchUrl: "https://wydowns.com/", siteProvider: "track website", licensingOnly: false, note: "Official full-day live racing VODs titled Wyoming Downs, Live Horse Racing, Month D, YYYY. Added to Stayblz TV." },
  { track: "Sweetwater Downs", channelId: "UCC3hF1F9MUXMaO7aoF_5acA", handle: "@WyomingHorseRacing", videoClass: "full_day", siteWatchUrl: "https://www.horsepalace.win/live-racing", siteProvider: "Wix site player", licensingOnly: false, note: "Official channel @WyomingHorseRacing streams race days live. Horse Palace also hosts a site player." },
  { track: "Energy Downs", channelId: "UCKiZJhmXC8puT_Q-P4fIwjw", handle: "@307horseracing-energydowns6", videoClass: "per_race", siteWatchUrl: null, siteProvider: null, licensingOnly: false, note: "Official per-race replays, including head-on copies." },
  { track: "Gillespie County Fair", channelId: null, handle: null, videoClass: "none", siteWatchUrl: "https://gillespiefair.com/pari-mutuel-horse-racing", siteProvider: null, licensingOnly: true, note: "No official YouTube race channel and no public race player on the fair site. Candidate for direct permission." },
  { track: "Ruidoso Downs", channelId: "UCVe4Cuh-WQyeSQJUHj3xHYg", handle: "@TripleCrown-RuidosoDowns", videoClass: "previews_or_highlights", siteWatchUrl: "https://www.raceruidoso.com/", siteProvider: "YouTube embeds of a qualifiers channel", licensingOnly: true, note: "Track-linked channel. Homepage embeds are from All American Qualifiers 2026, which is not treated as the official race source." },
  { track: "Zia Park", channelId: "UCXapd36GW6CM6P-l_ZPT4UQ", handle: "@ZiaParkCasino", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Casino and track channel; race matching only when a title names the race." },
  { track: "Sunland Park", channelId: null, handle: null, videoClass: "none", siteWatchUrl: "https://sunland-park.com/racing/", siteProvider: null, licensingOnly: true, note: "No official race YouTube channel found. Site embeds are third-party interviews." },
  { track: "Retama Park", channelId: "UCpbvgHvbEPkXIy0Pd5uYyHw", handle: "@retamapark2041", videoClass: "previews_or_highlights", siteWatchUrl: "https://www.retamapark.com/", siteProvider: null, licensingOnly: true, note: "Official channel exists; live racing is also on the track site." },
  { track: "Louisiana Downs", channelId: "UCjik52kCRn3mfG6kA7i6ypg", handle: "@louisianadowns", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official channel; race video only when a title names the race." },
  { track: "Delta Downs", channelId: "UCttaJhldQdSfQLc5zY2hkJw", handle: "@DeltaDowns", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official track channel." },
  { track: "Evangeline Downs", channelId: "UC27N8e5ohp1iMBaFbwtpxmQ", handle: "@EvangelineDowns", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official track channel." },
  { track: "Fonner Park", channelId: "UCDRF70vcaFvFOMoJ8gbLR3A", handle: "@FonnerPark", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official track channel." },
  { track: "Arapahoe Park", channelId: "UC4aZea9-wCb2oZcNsrHPCbQ", handle: "@ArapahoePark", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official track channel." },
  { track: "Colonial Downs", channelId: "UCiXgH12SkUv9T1mp7mfplhw", handle: "@ColonialDowns", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official track channel." },
  { track: "Presque Isle Downs", channelId: "UCjb5KkRO4c9NvGZ9j95yq7g", handle: "@PresqueIsleDowns", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official track channel." },
  { track: "SunRay Park", channelId: "UCc8BX6e9ylEOtceYcKSrZRw", handle: "@SunRayPark", videoClass: "previews_or_highlights", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "Official channel appears lightly used." },
  { track: "Penn National", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Mahoning Valley", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Mountaineer", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Will Rogers Downs", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Arizona Downs", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Fairmount Park", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Belterra Park", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Pocatello Downs", channelId: null, handle: null, videoClass: "none", siteWatchUrl: null, siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Weber Downs", channelId: null, handle: null, videoClass: "none", siteWatchUrl: "https://www.goldenspikeeventcenter.com/", siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Fair Meadows", channelId: null, handle: null, videoClass: "none", siteWatchUrl: "https://www.exposquare.com/p/happening/fairmeadows", siteProvider: null, licensingOnly: true, note: "No official YouTube race channel confirmed." },
  { track: "Columbus", channelId: null, handle: null, videoClass: "site_player", siteWatchUrl: "https://www.caesars.com/harrahs-columbus/racing", siteProvider: "track website", licensingOnly: true, note: "No official YouTube race channel confirmed." },
];
