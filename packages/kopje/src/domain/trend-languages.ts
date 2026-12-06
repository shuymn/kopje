// Imports nothing; the presenter also reads it (status-presenter.ts).

// SUPPORTED_LOCALES of Mastodon's LanguagesHelper (app/helpers/languages_helper.rb, valid_locale?): ISO_639_1,
// ISO_639_1_REGIONAL and ISO_639_3. Not GET /api/v1/instance/languages' list, nor the Accept-Language preference.
export const TREND_LANGUAGES: ReadonlySet<string> = new Set([
  ..."aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo".split(
    " ",
  ),
  ..."es et eu fa ff fi fj fo fr fy ga gd gl gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki".split(
    " ",
  ),
  ..."kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mn-Mong mr ms ms-Arab mt my na nb".split(
    " ",
  ),
  ..."nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sn so sq sr ss st".split(
    " ",
  ),
  ..."su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu".split(" "),
  ..."zh-CN zh-HK zh-TW zh-YUE".split(" "),
  ..."ast chr ckb cnr csb gsw jbo kab ldn lfn moh nds pdc sco sma smj szl tok vai xal zba zgh".split(" "),
]);

export const TREND_LANGUAGES_JSON = JSON.stringify([...TREND_LANGUAGES]);
