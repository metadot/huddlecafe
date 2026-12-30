// MIT: Copyright (c) 2026 Sam Saffron. Adapted from term-llm-romeo.
// Full notice ships at /room-extensions/ROMEO-LICENSE.txt. Only reviewed literal SVG.
// design-allow-file: preserve the MIT-licensed Romeo illustration palette.
export const ROMEO_SVG = `<svg aria-hidden="true" viewBox="0 0 120 85" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="romeo-ivory" x1="0" y1="0" x2="0.25" y2="1" gradientUnits="objectBoundingBox">
        <stop stop-color="#faf8f0"/><stop offset=".55" stop-color="#e9e5d9"/><stop offset="1" stop-color="#c8c1b2"/>
      </linearGradient>
      <!-- The body and both near legs share one continuous coat in the walking pose. -->
      <linearGradient id="romeo-coat" x1="0" y1="39" x2="0" y2="82" gradientUnits="userSpaceOnUse">
        <stop stop-color="#fcf9f0"/><stop offset=".28" stop-color="#ede9dd"/>
        <stop offset=".57" stop-color="#dfd8c9"/><stop offset=".94" stop-color="#f6f1e5"/><stop offset="1" stop-color="#d8cebb"/>
      </linearGradient>
      <linearGradient id="romeo-tan" x1="0" y1="0" x2=".6" y2="1">
        <stop stop-color="#c8ad80"/><stop offset=".5" stop-color="#ac8959"/><stop offset="1" stop-color="#7e6040"/>
      </linearGradient>
      <radialGradient id="romeo-nose" cx=".35" cy=".25" r=".8">
        <stop stop-color="#64605b"/><stop offset=".4" stop-color="#302f2d"/><stop offset="1" stop-color="#171919"/>
      </radialGradient>
      <radialGradient id="romeo-muzzle" cx=".48" cy=".3" r=".75">
        <stop stop-color="#fffdf5"/><stop offset=".6" stop-color="#e9e6dc"/><stop offset="1" stop-color="#c2baaa"/>
      </radialGradient>
    </defs>
    <ellipse cx="61" cy="82" rx="39" ry="1.5" fill="#000" opacity=".13"/>
    <g class="romeo-bed" stroke="#77767b" stroke-width=".9" stroke-linejoin="round">
      <g class="romeo-bed-cushion">
        <path d="M20 77L18 74L22 72L21 69L27 69Q39 60 65 63Q89 61 101 70L105 70L104 74L108 77L103 79Q89 85 62 83Q34 85 20 80Z" fill="#a6a3aa"/>
        <ellipse cx="63" cy="73" rx="32" ry="6.5" fill="#77757d" stroke="none"/>
        <path d="M23 76Q36 84 63 81Q92 84 104 76" fill="none" stroke="#c7c3c9" stroke-width="4"/>
        <path d="M27 71L30 74L33 71M38 68L40 72L43 69M51 66L52 69M80 68L78 71M93 71L92 74M31 79L33 76M44 81L46 78M74 80L76 77M93 78L95 75" fill="none" stroke="#d0cbd0" stroke-width=".7"/>
      </g>
    </g>
    <g class="romeo-facing" stroke="#79634d" stroke-width="1.05" stroke-linecap="round" stroke-linejoin="round">
      <g class="romeo-awake">
        <!-- The far legs are shaded and sit behind the torso. -->
        <g class="romeo-rig-leg" data-rig-leg="far-hind">
          <path class="romeo-leg-outline" data-leg="far-hind" fill="#968875" stroke="#968875" stroke-width="1.3" stroke-linejoin="round"/>
          <path class="romeo-leg-fill" fill="#c9bca7" stroke="none"/>
          <path class="romeo-leg-toes" fill="none" stroke="#8d7f6c" stroke-width=".5"/>
        </g>
        <g class="romeo-rig-leg" data-rig-leg="far-front">
          <path class="romeo-leg-outline" data-leg="far-front" fill="#968875" stroke="#968875" stroke-width="1.3" stroke-linejoin="round"/>
          <path class="romeo-leg-fill" fill="#c9bca7" stroke="none"/>
          <path class="romeo-leg-toes" fill="none" stroke="#8d7f6c" stroke-width=".5"/>
        </g>
        <!-- Near legs: outline behind the torso, fill over it, so haunch and shoulder grow out of the body. -->
        <path class="romeo-leg-outline" data-leg="near-hind" fill="#a1937e" stroke="#a1937e" stroke-width="1.3" stroke-linejoin="round"/>
        <path class="romeo-leg-outline" data-leg="near-front" fill="#a1937e" stroke="#a1937e" stroke-width="1.3" stroke-linejoin="round"/>
        <g class="romeo-torso">
          <path class="romeo-tail" d="M31 48Q21 43 19 32C18 28 22 27 24 31Q27 39 36 42Z" fill="url(#romeo-ivory)"/>
          <path d="M27 49C28 41 34 39 43 40Q57 42 65 39Q71 37 75 32L86 39L86 50Q85 61 77 63C64 67 56 57 45 59Q36 61 30 58Q25 55 27 49Z" fill="url(#romeo-coat)"/>
          <path d="M40 59Q49 52 59 57Q64 60 74 60L73 63C64 64 57 56 45 58.5Z" fill="#cdbd9f" opacity=".55" stroke="none"/>
        </g>
        <g class="romeo-rig-leg" data-rig-leg="near-hind">
          <path class="romeo-leg-fill" fill="url(#romeo-coat)" stroke="none"/>
          <path class="romeo-leg-crease" fill="none" stroke="#bdae95" stroke-width=".7"/>
          <path class="romeo-leg-toes" fill="none" stroke="#a39380" stroke-width=".5"/>
        </g>
        <g class="romeo-rig-leg" data-rig-leg="near-front">
          <path class="romeo-leg-fill" fill="url(#romeo-coat)" stroke="none"/>
          <path class="romeo-leg-crease" fill="none" stroke="#bdae95" stroke-width=".7"/>
          <path class="romeo-leg-toes" fill="none" stroke="#a39380" stroke-width=".5"/>
        </g>
        <g class="romeo-fore">
          <path d="M27.5 49C29 41 35 39 43 40.7Q48 41 45 47L43 46Q42 52 35 54L36 52Q32 54 27 53Z" fill="url(#romeo-tan)" stroke="none"/>
          <path d="M81 48Q84 52 82 54L81 53L80 56" fill="none" stroke="#cabb9e" stroke-width=".7"/>
          <path d="M74 46Q82 49 90 43L88 38L75 40Z" fill="#258fc7" stroke="#367497"/>
          <g class="romeo-tag">
            <circle cx="85" cy="47" r="2.2" fill="#ebc472" stroke="#ac8544" stroke-width=".7"/>
            <path d="M84.4 46.1h.5q.8 0 .5.6l-.8.2.9 1M84.4 46.1v1.8" fill="none" stroke="#977438" stroke-width=".4"/>
          </g>
          <!-- Soft wedge-shaped head, folded button ear, white blaze and a short scruffy muzzle. -->
          <g class="romeo-head">
            <path d="M73 35Q68 28 73 20Q78 13 88 16Q99 16 101 26L100 31Q109 31 110 36Q111 44 101 47L93 48L89 51L87 48Q75 47 73 35Z" fill="url(#romeo-tan)"/>
            <path d="M87 17Q89 22 87 28L89 31Q100 29 109 35Q114 40 110 45Q108 49 101 50Q96 55 90 52Q82 51 80 45Q77 40 82 35Q85 30 84 26L84 17Z" fill="url(#romeo-muzzle)" stroke="none"/>
            <path d="M77 19Q70 16 66 22Q65 25 71 34Q73 37 75 34L81 24Q82 21 77 19Z" fill="#59402c"/>
            <path d="M70 22Q73 21 77 23L73 30" fill="none" stroke="#d79b53" stroke-width="1.2"/>
            <path d="M91 26Q92 22 96 23Q99 22 102 26M93 24L92 27M98 24L100 27" fill="none" stroke="#d2bd99" stroke-width=".8"/>
            <path class="romeo-grumpy-brow" d="M93 25L99 28" fill="none" stroke="#634229" stroke-width="1.8"/>
            <ellipse class="romeo-bark-mouth" cx="102" cy="44" rx="3.8" ry="3.2" fill="#49312d" stroke="#79634d"/>
            <g class="romeo-eye">
              <ellipse cx="96" cy="29" rx="1.8" ry="2" fill="#302b27" stroke="none"/>
              <circle cx="96.5" cy="28.4" r=".55" fill="#fff8e9" stroke="none"/>
            </g>
            <path d="M105 33Q113 31 114 35Q115 39 109 40Q104 38 105 33Z" fill="url(#romeo-nose)" stroke="#3f3d38" stroke-width=".55"/>
            <path d="M107 34L109 34" stroke="#89807a" stroke-width=".7"/>
            <g class="romeo-tongue">
              <path d="M96 42Q101 46 108 41Q108 49 101 51Q97 49 96 42Z" fill="#46302d" stroke="#756052" stroke-width=".5"/>
              <path d="M100 45Q104 43 106 46L109 52Q110 56 106 57Q101 56 100 51Z" fill="#ce8490" stroke="#a36a73" stroke-width=".5"/>
              <path d="M103 46Q103 51 106 54" fill="none" stroke="#ac6977" stroke-width=".5"/>
            </g>
            <path d="M95 41Q100 45 107 41" fill="none" stroke="#76604e" stroke-width=".85"/>
            <path d="M83 36Q80 37 78 40M85 40Q80 42 79 46M88 44Q85 49 85 52M92 46Q91 52 93 55M99 47Q98 52 100 54M101 39Q108 39 112 43M100 36Q107 34 112 37" fill="none" stroke="#b9b1a2" stroke-width=".5"/>
            <path d="M83 38Q79 41 78 44M88 43Q83 47 83 51M95 47Q96 52 94 55M104 41Q109 43 110 47M101 45Q103 49 102 52M86 19L86 29" fill="none" stroke="#faf8ed" stroke-width=".6"/>
          </g>
          <path d="M45 48Q49 51 49 54M48 47Q51 49 51 51M63 45Q60 48 60 50M74 50Q76 54 74 57M77 52L77 54" stroke="#fffdf4" stroke-width=".6" fill="none"/>
        </g>
      </g>
      <g class="romeo-asleep">
        <g class="romeo-nap-body">
          <path d="M25 72Q20 60 32 53Q43 47 58 51Q73 53 79 65L85 76Q74 82 54 81L35 81Q27 80 25 72Z" fill="url(#romeo-ivory)"/>
          <path d="M27 58Q33 51 43 52Q49 56 43 62Q36 65 25 64Z" fill="url(#romeo-tan)" stroke="none"/>
          <path d="M47 62Q35 58 30 66Q24 76 39 78Q45 79 51 77" fill="none" stroke="#c6b79f" stroke-width="5"/>
          <path d="M47 61Q35 57 30 65Q25 73 35 75" fill="none" stroke="#f9f2e5" stroke-width="4"/>
          <path d="M60 75Q69 72 83 75Q87 76 86 80L62 81Z" fill="#f5eddf"/>
          <path d="M68 64L73 74L81 70L76 60Z" fill="#258fc7" stroke="#367497"/>
          <path d="M72 61Q78 53 88 57Q96 59 97 68L103 72Q105 79 96 80L82 79Q71 77 70 70Z" fill="url(#romeo-tan)"/>
          <path d="M88 58Q91 62 89 69Q96 68 102 73Q106 78 100 80Q94 83 89 79Q82 80 81 75Q79 71 85 68L85 66Z" fill="url(#romeo-muzzle)" stroke="none"/>
          <path d="M87 73Q81 72 79 77M89 77L86 81M93 78L94 82M97 77Q101 78 103 81" fill="none" stroke="#f6f3e9" stroke-width=".55"/>
          <path d="M77 59Q70 57 67 62Q67 68 75 73Q78 73 81 65Z" fill="#59402c"/>
          <path d="M71 62L75 67" stroke="#cf914c" fill="none"/>
          <path d="M87 68Q90 71 93 68" fill="none" stroke="#514436" stroke-width="1.2"/>
          <path d="M99 71Q105 70 105 73Q105 76 101 77L98 74Z" fill="#36312e" stroke="none"/>
          <path d="M92 75L94 76M73 79L76 79" fill="none" stroke="#b8a68d" stroke-width=".7"/>
        </g>
      </g>
    </g>
    <g class="romeo-asleep romeo-zzz" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.3">
      <path d="M91 46h5l-5 5h5"/><path d="M101 36h4l-4 4h4" opacity=".65"/>
    </g>
    <!-- A brief, non-graphic bedtime habit: planted paws and moving hindquarters. -->
    <g class="romeo-bedtime" stroke="#79634d" stroke-width="1" stroke-linecap="round" stroke-linejoin="round">
      <path d="M36 51Q32 62 37 70L35 78Q32 82 40 81L44 79L44 65L45 52Z" fill="#c9bca7"/>
      <path d="M28 52Q24 63 29 70L26 78Q24 82 33 81L36 78L36 66L39 53Z" fill="url(#romeo-ivory)"/>
      <g class="romeo-hips">
        <path d="M30 48Q19 41 22 30Q25 28 26 34Q29 40 36 42" fill="url(#romeo-ivory)"/>
        <path d="M27 44Q34 36 49 39L71 45Q80 47 81 57L74 63Q61 63 47 59Q27 64 25 53Z" fill="url(#romeo-ivory)"/>
        <path d="M29 43Q38 38 45 40L44 49Q36 55 26 51" fill="url(#romeo-tan)" stroke="none"/>
        <path d="M47 44L50 46M51 44L54 46M46 56L50 57" fill="none" stroke="#c4b69f" stroke-width=".7"/>
      </g>
      <!-- Forepaws stay braced against the cushion, not stepping like the walking gait. -->
      <path d="M68 53L73 64L81 68Q83 71 77 71L71 69L61 57" fill="#dfd3c0"/>
      <path d="M73 55L78 67L87 70Q91 74 83 74L76 72L67 60" fill="url(#romeo-ivory)"/>
      <path d="M82 72L83 74M85 72L86 74" stroke="#ad9d89" stroke-width=".6"/>
      <path d="M68 46Q76 51 84 47L84 51Q77 57 69 51Z" fill="#258fc7" stroke="#367497"/>
      <g class="romeo-bedtime-head">
        <path d="M70 37Q68 27 78 24Q91 21 96 33L96 40L103 46Q104 54 94 56L79 52Q70 49 70 37Z" fill="url(#romeo-tan)"/>
        <path d="M85 25Q89 28 85 39Q96 38 103 47Q108 53 101 55Q96 62 88 58Q80 61 78 52Q74 47 81 40L84 37Z" fill="url(#romeo-muzzle)" stroke="none"/>
        <path d="M85 47Q79 48 77 52M86 52Q81 56 82 60M91 55Q89 59 91 63M97 54Q99 59 96 61M100 47Q105 48 107 52" fill="none" stroke="#f6f3e9" stroke-width=".55"/>
        <path d="M77 27Q65 23 64 32Q66 40 74 42L81 32Z" fill="#59402c"/>
        <path d="M69 30L75 35" fill="none" stroke="#967047"/>
        <path d="M88 38Q90 40 93 38" fill="none" stroke="#42372d" stroke-width="1.2"/>
        <path d="M98 46Q105 44 106 48Q105 52 100 52L97 49Z" fill="#35312e" stroke="none"/>
        <path d="M84 46L79 49M86 50L83 55M90 53L89 58M94 54L94 57M97 43L101 45" fill="none" stroke="#b7a993" stroke-width=".65"/>
        <path d="M85 37L87 33L89 35L91 32L92 35L95 35" fill="none" stroke="#d8bf94" stroke-width="1.3"/>
      </g>
    </g>
    <!-- Front-facing sit and paws-up greeting, drawn from Romeo's sofa portraits. -->
    <g class="romeo-upright" stroke="#79634d" stroke-width="1" stroke-linecap="round" stroke-linejoin="round">
      <path class="romeo-sit-tail" d="M43 75Q29 77 31 70Q32 68 34 72L45 72" fill="url(#romeo-ivory)"/>
      <path d="M46 53Q37 64 41 76L38 79Q38 82 50 81L72 81Q85 82 82 78L78 75Q81 61 73 53Z" fill="#ddd2bf"/>
      <g class="romeo-upright-chest">
        <path d="M48 37Q42 44 45 53Q42 59 45 64Q43 71 51 74Q63 80 74 72Q79 68 76 60Q79 54 75 50Q77 43 71 37Z" fill="url(#romeo-ivory)"/>
        <path d="M48 47Q44 53 44 58M51 49Q47 55 47 62M55 50Q52 57 53 65M62 51Q58 59 60 69M68 49Q71 56 69 64M74 48Q79 54 77 61M48 65Q46 71 50 75M66 66Q65 73 68 75" fill="none" stroke="#f7f4e9" stroke-width=".65"/>
        <path d="M49 42Q60 47 72 41L71 45Q60 50 49 46Z" fill="#258fc7" stroke="#367497"/>
        <circle cx="61" cy="48" r="2.1" fill="#ebc472" stroke="#ac8544" stroke-width=".6"/>
        <path d="M51 50L54 55L55 52M65 52L63 58L67 55M56 62L58 66L61 62M69 63L68 67" fill="none" stroke="#bfb29f" stroke-width=".65"/>
      </g>
      <g class="romeo-ground-paws" fill="url(#romeo-ivory)">
        <path d="M48 56L47 75Q43 78 46 81L55 81L56 77L55 58"/>
        <path d="M66 58L66 77L65 80Q68 83 77 81L77 78L73 75L73 56"/>
        <path d="M49 79v2M52 79v2M69 79v2M72 79v2" stroke="#ad9d89" stroke-width=".6"/>
      </g>
      <g class="romeo-raised-paws" fill="url(#romeo-ivory)">
        <path d="M48 57Q38 56 38 45Q35 41 39 39Q45 36 48 42L52 47L55 51Q54 56 48 57Z"/>
        <path d="M68 54Q66 49 73 43Q74 37 79 39Q85 40 83 45Q81 56 74 57Z"/>
        <path d="M39 41L40 44M42 40L43 43M78 41L77 44M81 42L80 45" stroke="#a39380" stroke-width=".65"/>
        <path d="M43 47Q45 45 47 48M75 48Q77 45 79 47" fill="none" stroke="#b6a390" stroke-width="1.2"/>
      </g>
      <g class="romeo-front-head">
        <path d="M43 22C42 15 48 10 55 11Q61 8 68 12C78 12 81 19 79 27L78 34Q74 45 62 47Q48 46 44 36Z" fill="url(#romeo-tan)" stroke="#95816a" stroke-width=".65"/>
        <path d="M48 16Q41 11 38 16Q35 22 40 29Q43 32 46 27L50 20Z" fill="#4b3a2c" stroke="#6e5840" stroke-width=".65"/>
        <path d="M73 16Q79 11 83 18Q86 25 81 32Q78 34 76 28L71 21Z" fill="#49392c" stroke="#6e5840" stroke-width=".65"/>
        <path d="M40 17Q39 23 43 27M80 18Q83 24 79 29" fill="none" stroke="#947550" stroke-width=".65"/>
        <path d="M59 13Q61 11 62 15L61 25L64 32Q72 30 77 36Q81 43 76 47Q72 53 64 53Q56 55 49 50Q42 45 44 38Q47 31 56 31L59 24Z" fill="url(#romeo-muzzle)" stroke="none"/>
        <path d="M60 28Q61 29 60.5 31" fill="none" stroke="#c5a8a0" stroke-width=".8"/>
        <path d="M48 25Q52 22 56 26Q52 29 48 27Z M66 26Q70 22 74 25L74 27Q70 29 66 26Z" fill="#514333" stroke="none"/>
        <g class="romeo-eye" stroke="none">
          <ellipse cx="52.5" cy="26" rx="1.8" ry="1.6" fill="#201f1b"/><ellipse cx="70.2" cy="26" rx="1.8" ry="1.6" fill="#201f1b"/>
          <circle cx="53" cy="25.5" r=".4" fill="#e5dccc"/><circle cx="70.7" cy="25.5" r=".4" fill="#e5dccc"/>
        </g>
        <!-- Curved, overlapping hair follows the brow and fans out from the nose. -->
        <g fill="none" stroke-linecap="round" stroke-width=".55" stroke="#d5c3a4">
          <path d="M55 17Q50 18 46 23M56 19Q50 20 47 25M55 21Q52 20 49 23M58 16Q55 20 55 23M65 17Q70 17 75 23M65 20Q71 19 75 25M68 22Q72 21 76 25M63 15Q65 19 65 23"/>
          <path d="M49 15Q45 18 44 23M72 15Q77 19 77 24M48 29Q44 33 43 38M75 29Q79 33 80 38"/>
        </g>
        <g fill="none" stroke-linecap="round" stroke-width=".5" stroke="#faf8ed">
          <path d="M60 15Q61 20 59 26M62 17L61 28M57 30Q49 29 44 36M55 33Q48 32 42 40M54 36Q46 35 42 43M54 39Q47 39 44 47M57 43Q50 43 48 51M60 45Q55 47 55 53M64 45Q65 50 63 54M67 43Q73 46 72 52M69 40Q78 42 80 47M69 36Q78 35 82 41M67 33Q75 31 79 35"/>
        </g>
        <g fill="none" stroke="#b5ac9c" stroke-width=".45">
          <path d="M55 35Q48 35 45 39M54 39Q48 41 47 45M58 44L55 49M64 45L66 51M68 41Q74 43 76 47M69 36Q75 35 79 39"/>
        </g>
        <path class="romeo-grumpy-brow" d="M48 22L55 25M67 25L74 22" fill="none" stroke="#634c36" stroke-width="1.2"/>
        <g class="romeo-neutral-mouth" fill="none" stroke="#75695c" stroke-width=".7">
          <path d="M61 40v3Q57 46 54 43M61 43Q65 46 68 43"/>
        </g>
        <g class="romeo-content-smile">
          <path d="M53 41Q61 46 69 41Q67 49 61 49Q55 48 53 41Z" fill="#463b34" stroke="#968572" stroke-width=".55"/>
          <path d="M56 44Q61 46 66 44" fill="none" stroke="#d5cbbb" stroke-width="1.1"/>
          <path d="M58 48Q61 46 64 48" fill="none" stroke="#bc8b91" stroke-width=".8"/>
        </g>
        <g class="romeo-front-pant">
          <path d="M54 41Q61 46 69 40Q70 50 62 53Q55 51 54 41Z" fill="#44312e" stroke="#756052" stroke-width=".6"/>
          <path d="M59 45Q64 44 66 47L67 54Q66 58 62 57Q57 55 59 45Z" fill="#ce8490" stroke="#a36a73" stroke-width=".5"/>
          <path d="M62 47L63 54" fill="none" stroke="#ac6977" stroke-width=".5"/>
        </g>
        <g class="romeo-yawn-mouth">
          <path d="M55 39Q61 36 68 40Q71 47 67 56Q61 62 56 55Q51 47 55 39Z" fill="#382627" stroke="#92816d" stroke-width="1.6"/>
          <path d="M57 51Q61 46 65 51L66 56Q61 59 57 55Z" fill="#bc7885" stroke="none"/>
          <path d="M56 42L57 46L58 42M65 42L66 46L67 42M57 54L59 56M64 56L66 54" fill="#e0d5bc" stroke="#e0d5bc" stroke-width=".65"/>
          <path d="M53 43Q49 49 54 55M70 43Q74 50 69 56M57 58L56 61M65 59L66 61" fill="none" stroke="#e9e3d6" stroke-width=".75"/>
        </g>
        <path d="M55 33Q61 30 67 33Q69 36 65 39Q61 42 56 38Q53 36 55 33Z" fill="url(#romeo-nose)" stroke="#3f3d38" stroke-width=".55"/>
        <path d="M56 35Q58 34 59 36M63 36Q65 34 66 35" fill="none" stroke="#151718" stroke-width="1"/>
        <path d="M58 32.9Q61 32 63 32.8" fill="none" stroke="#88827a" stroke-width=".45"/>
      </g>
    </g>
    <!-- Awake, chin-on-paws flop before the deeper curled-up sleep. -->
    <g class="romeo-flopped" stroke="#79634d" stroke-width="1" stroke-linecap="round" stroke-linejoin="round">
      <g class="romeo-nap-body">
        <path d="M26 69Q18 51 38 48L44 46L46 49Q66 47 76 60L89 73L86 78L30 79Z" fill="url(#romeo-ivory)"/>
        <path d="M26 55Q31 49 41 49L43 56Q36 62 25 61" fill="url(#romeo-tan)" stroke="none"/>
        <path d="M29 69Q16 71 18 62" fill="none" stroke="#e3d9c8" stroke-width="5"/>
        <path d="M67 73Q80 70 90 74L101 77Q105 82 96 81L68 81Z" fill="#eee4d3"/>
        <path d="M46 74Q59 70 74 75L82 78Q85 82 76 81L46 81Z" fill="#faf3e6"/>
        <path d="M54 62L62 69L76 64L73 58Z" fill="#258fc7" stroke="#367497"/>
        <path d="M55 60Q57 48 71 49Q85 49 88 59L93 69Q91 76 78 77L62 73Q55 70 55 60Z" fill="url(#romeo-tan)"/>
        <path d="M70 50Q73 54 72 61Q85 60 92 68Q97 73 89 76Q85 82 78 77Q70 80 66 73Q60 73 62 67Q63 63 68 61Z" fill="url(#romeo-muzzle)" stroke="none"/>
        <path d="M70 66Q64 66 60 70M71 70Q65 73 65 77M77 73Q74 77 75 81M82 74Q85 78 82 81M87 72Q91 74 93 77" fill="none" stroke="#f6f3e9" stroke-width=".55"/>
        <path d="M61 52Q51 48 49 55Q49 61 59 66L66 56Z" fill="#59402c"/>
        <path d="M54 54L60 59" fill="none" stroke="#967047"/>
        <path d="M75 61Q78 63 81 61" fill="none" stroke="#42372d" stroke-width="1.3"/>
        <path d="M86 67Q94 65 95 69Q94 73 89 73L85 70Z" fill="#35312e" stroke="none"/>
        <path d="M69 68L72 69M76 71L78 72M46 55L49 58M51 55L54 59M72 79v2M76 79v2M95 79v2" fill="none" stroke="#b7a993" stroke-width=".65"/>
      </g>
    </g>
    <!-- Belly-up sprawl: loose paws, pale pink skin and Romeo's grey belly freckles. -->
    <g class="romeo-bellyup" stroke="#958673" stroke-width=".65" stroke-linecap="round" stroke-linejoin="round">
      <g class="romeo-belly-breathe">
        <path d="M27 68Q16 67 15 59Q12 57 12 61Q13 72 27 74" fill="url(#romeo-ivory)"/>
        <path class="romeo-belly-hind" d="M34 61Q24 55 23 44Q22 40 27 40Q32 43 32 51L43 60" fill="url(#romeo-ivory)"/>
        <path d="M27 69Q27 57 42 55Q63 51 81 62Q88 66 87 76Q73 83 52 81Q32 83 27 74Z" fill="url(#romeo-ivory)"/>
        <path d="M37 65Q43 57 55 58Q69 57 74 65Q77 72 67 76Q49 80 36 73Z" fill="#dcc9c4" stroke="none"/>
        <g fill="#9b9391" opacity=".72" stroke="none">
          <path d="M40 63Q44 59 47 62L46 67Q40 70 40 63M53 68Q55 63 59 65Q62 68 57 71Q53 72 53 68M64 60Q68 60 69 64L65 66Q61 64 64 60M67 71Q71 68 73 71Q73 75 68 75Z"/>
          <ellipse cx="47" cy="73" rx="2.8" ry="1.8"/><ellipse cx="53" cy="61" rx="1.9" ry="1.3"/>
        </g>
        <path d="M35 69Q28 68 24 73L20 77Q17 81 23 81L34 76L41 73" fill="url(#romeo-ivory)"/>
        <g class="romeo-loose-paws">
          <path d="M70 64Q67 56 71 49Q73 46 77 49Q80 52 75 56L79 64M81 66Q84 56 89 55Q94 56 90 60L86 69" fill="url(#romeo-ivory)"/>
          <path d="M72 49L74 51M75 49L77 51M88 57L90 59" fill="none" stroke="#aa9b89" stroke-width=".5"/>
        </g>
        <path d="M79 64L89 68L90 73L80 70Z" fill="#258fc7" stroke="#367497"/>
        <path d="M31 66L28 62M37 59L35 56M53 56L51 53M59 79L61 81M38 77L37 80M66 59L68 56" fill="none" stroke="#f6f3e9" stroke-width=".7"/>
        <!-- Head tipped back on the floor: ears fall open, tongue lolls out of a happy grin. -->
        <g class="romeo-belly-head" transform="translate(96 63) rotate(166) scale(.58) translate(-61 -31)" stroke="#79634d" stroke-width="1">
          <path class="romeo-belly-ear" d="M49 15Q42 9 34 10Q28 12 31 17Q35 22 44 24Z" fill="#4b3a2c" stroke="#6e5840" stroke-width=".65"/>
          <path class="romeo-belly-ear" d="M72 15Q79 9 87 10Q93 12 90 17Q86 22 77 24Z" fill="#49392c" stroke="#6e5840" stroke-width=".65"/>
            <path d="M43 22C42 15 48 10 55 11Q61 8 68 12C78 12 81 19 79 27L78 34Q74 45 62 47Q48 46 44 36Z" fill="url(#romeo-tan)" stroke="#95816a" stroke-width=".65"/>
            <path d="M59 13Q61 11 62 15L61 25L64 32Q72 30 77 36Q81 43 76 47Q72 53 64 53Q56 55 49 50Q42 45 44 38Q47 31 56 31L59 24Z" fill="url(#romeo-muzzle)" stroke="none"/>
            <path d="M60 28Q61 29 60.5 31" fill="none" stroke="#c5a8a0" stroke-width=".8"/>
            <path d="M48 25Q52 22 56 26Q52 29 48 27Z M66 26Q70 22 74 25L74 27Q70 29 66 26Z" fill="#514333" stroke="none"/>
            <g class="romeo-eye" stroke="none">
              <ellipse cx="52.5" cy="26" rx="1.8" ry="1.6" fill="#201f1b"/><ellipse cx="70.2" cy="26" rx="1.8" ry="1.6" fill="#201f1b"/>
              <circle cx="53" cy="25.5" r=".4" fill="#e5dccc"/><circle cx="70.7" cy="25.5" r=".4" fill="#e5dccc"/>
            </g>
            <!-- Curved, overlapping hair follows the brow and fans out from the nose. -->
            <g fill="none" stroke-linecap="round" stroke-width=".55" stroke="#d5c3a4">
              <path d="M55 17Q50 18 46 23M56 19Q50 20 47 25M55 21Q52 20 49 23M58 16Q55 20 55 23M65 17Q70 17 75 23M65 20Q71 19 75 25M68 22Q72 21 76 25M63 15Q65 19 65 23"/>
              <path d="M49 15Q45 18 44 23M72 15Q77 19 77 24M48 29Q44 33 43 38M75 29Q79 33 80 38"/>
            </g>
            <g fill="none" stroke-linecap="round" stroke-width=".5" stroke="#faf8ed">
              <path d="M60 15Q61 20 59 26M62 17L61 28M57 30Q49 29 44 36M55 33Q48 32 42 40M54 36Q46 35 42 43M54 39Q47 39 44 47M57 43Q50 43 48 51M60 45Q55 47 55 53M64 45Q65 50 63 54M67 43Q73 46 72 52M69 40Q78 42 80 47M69 36Q78 35 82 41M67 33Q75 31 79 35"/>
            </g>
            <g fill="none" stroke="#b5ac9c" stroke-width=".45">
              <path d="M55 35Q48 35 45 39M54 39Q48 41 47 45M58 44L55 49M64 45L66 51M68 41Q74 43 76 47M69 36Q75 35 79 39"/>
            </g>
            <g class="romeo-belly-smile">
              <path d="M53 41Q61 46 69 41Q67 49 61 49Q55 48 53 41Z" fill="#463b34" stroke="#968572" stroke-width=".55"/>
              <path d="M56 44Q61 46 66 44" fill="none" stroke="#d5cbbb" stroke-width="1.1"/>
              <path d="M58 48Q61 46 64 48" fill="none" stroke="#bc8b91" stroke-width=".8"/>
            </g>
            <path d="M55 33Q61 30 67 33Q69 36 65 39Q61 42 56 38Q53 36 55 33Z" fill="url(#romeo-nose)" stroke="#3f3d38" stroke-width=".55"/>
            <path d="M56 35Q58 34 59 36M63 36Q65 34 66 35" fill="none" stroke="#151718" stroke-width="1"/>
            <path d="M58 32.9Q61 32 63 32.8" fill="none" stroke="#88827a" stroke-width=".45"/>
        </g>
        <g class="romeo-belly-tongue" stroke-width=".55">
          <path d="M92.5 55Q89 55.5 87 58Q85 61.5 86 64Q87.8 65.6 89.6 63.2Q90.6 60 93.5 57.5Z" fill="#ce8490" stroke="#a36a73"/>
          <path d="M91 56.6Q88.6 59 88.2 62.6" fill="none" stroke="#ac6977" stroke-width=".45"/>
        </g>
      </g>
    </g>
  </svg>`;
