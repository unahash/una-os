// SPDX-License-Identifier: AGPL-3.0-only

use std::{collections::BTreeMap, sync::OnceLock};

pub const COOKIE_NAME: &str = "una-ui-locale";

pub struct Language {
    pub tag: &'static str,
    pub direction: &'static str,
    source: &'static str,
    catalog: OnceLock<Catalog>,
}

pub struct Catalog {
    messages: BTreeMap<String, String>,
    pub json: String,
}

impl Catalog {
    pub fn get(&self, key: &str) -> &str {
        self.messages.get(key).map_or("", String::as_str)
    }
}

impl Language {
    const fn new(tag: &'static str, direction: &'static str, source: &'static str) -> Self {
        Self {
            tag,
            direction,
            source,
            catalog: OnceLock::new(),
        }
    }

    pub fn name(&self) -> &str {
        self.catalog().get("languageName")
    }

    pub fn catalog(&self) -> &Catalog {
        self.catalog.get_or_init(|| {
            let mut messages = serde_json::from_str::<BTreeMap<String, String>>(ENGLISH)
                .expect("the English locale catalog must be valid");
            if self.tag != "en" {
                if let Ok(localized) = serde_json::from_str::<BTreeMap<String, String>>(self.source)
                {
                    for (key, value) in &mut messages {
                        if let Some(translation) = localized.get(key).filter(|s| !s.is_empty()) {
                            value.clone_from(translation);
                        }
                    }
                }
            }
            let json = serde_json::to_string(&messages).expect("locale messages serialize");
            Catalog { messages, json }
        })
    }
}

const ENGLISH: &str = include_str!("../../../ui/web/locales/en.json");

pub static LANGUAGES: [Language; 9] = [
    Language::new("en", "ltr", ENGLISH),
    Language::new(
        "zh-Hans",
        "ltr",
        include_str!("../../../ui/web/locales/zh-Hans.json"),
    ),
    Language::new("hi", "ltr", include_str!("../../../ui/web/locales/hi.json")),
    Language::new("es", "ltr", include_str!("../../../ui/web/locales/es.json")),
    Language::new("ar", "rtl", include_str!("../../../ui/web/locales/ar.json")),
    Language::new("fr", "ltr", include_str!("../../../ui/web/locales/fr.json")),
    Language::new("bn", "ltr", include_str!("../../../ui/web/locales/bn.json")),
    Language::new("pt", "ltr", include_str!("../../../ui/web/locales/pt.json")),
    Language::new("ru", "ltr", include_str!("../../../ui/web/locales/ru.json")),
];

pub fn english() -> &'static Language {
    &LANGUAGES[0]
}

pub fn find(tag: &str) -> Option<&'static Language> {
    LANGUAGES
        .iter()
        .find(|language| language.tag.eq_ignore_ascii_case(tag))
}
