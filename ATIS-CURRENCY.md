# KMEM ATIS currency

[FAA JO 7110.65 §2-9-2](https://www.faa.gov/air_traffic/publications/atpubs/atc_html/chap2_section_9.html) calls for a new broadcast on receipt of official weather or other pertinent changes. A new runway assignment can change the ATIS letter while the weather observation time stays the same.

KMEM uses a local 60-minute operational limit. Compare elapsed UTC time with the validated observation timestamp before rounding an age label. A usable ATIS requires an OK, current source. At exactly 60 minutes the report loses operational authority. The Board's 90-minute escalation describes feed health only. Reloads, downloads, a new letter, and corrections never restart the age. An independent valid later observation can restore authority.

Use the newest complete validated revision. Within one observation time, accept forward letter progression including Z to A. A changed same-letter wind-shear state requires evidence of a later publication. A partial or stale negative cannot cancel a prior advisory. Preserve last-reported observations and their timestamps, retain reported restrictions and apply the existing NOTAM precedence and reopening safeguards. A retained observation cannot override a current report for that field. Historical searches remain separate from operational decisions.
