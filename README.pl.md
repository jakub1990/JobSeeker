# JobSeeker

[English](README.md) | **Polski**

Narzędzie z AI do szukania pracy: zbiera oferty z wielu portali, usuwa duplikaty, ocenia ich dopasowanie do CV oraz śledzi aplikacje i follow-upy.

## Demo


https://github.com/user-attachments/assets/13a4c130-a8f0-4c64-a7d8-1eef18fae458

## Po co powstało

Ręczne przeglądanie wielu portali zajmuje czas, a ta sama oferta pojawia się w kilku miejscach. Chciałem mieć jedną listę, uporządkowaną według dopasowania do mojego CV. Korzystam z JobSeekera we własnym szukaniu pracy.

## Funkcje

- Skanowanie publicznych portali i import alertów o pracy z Gmaila (dostęp tylko do odczytu)
- Usuwanie duplikatów między źródłami
- Ocena dopasowania do CV w skali 1–100; 70+ (do zmiany) to mocne dopasowanie
- Filtry lokalizacji i rodzaju umowy
- Szkice wiadomości aplikacyjnych i follow-upów
- Śledzenie etapów rekrutacji i przypomnienia o follow-upach
- Eksport do CSV i JSON

## Filtry lokalizacji

Obecne reguły wynikają z mojej sytuacji i są zapisane w kodzie:

- praca zdalna: akceptowana
- hybrydowa: tylko Warszawa
- stacjonarna: tylko w mieście zamieszkania wykrytym z CV

Inne reguły można ustawić, zmieniając `isLocationDisallowedByWorkMode` w `server.ts` i odpowiadającą mu funkcję w `src/utils/formatters.ts`. Część źródeł odpytuje też bezpośrednio Białystok.

## Technologie

React, TypeScript, Vite, Tailwind CSS, Express, Firebase (Authentication, Firestore), SQLite, OpenAI API lub Gemini API.

## Uruchomienie

Wymagania: aktualny Node.js z wbudowaną obsługą SQLite i TypeScriptu (zalecany 24 lub nowszy), projekt Firebase i klucz API OpenAI lub Gemini.

1. Zainstaluj zależności:
   ```bash
   npm install
   ```
2. Utwórz pliki konfiguracyjne:
   ```bash
   cp .env.example .env
   ```
   ```bash
   cp firebase-applet-config.example.json firebase-applet-config.json
   ```
3. Wpisz jeden klucz API do `.env` (przy obu używany jest OpenAI), a ustawienia aplikacji webowej Firebase do `firebase-applet-config.json`.
4. W Firebase włącz logowanie przez Google, utwórz bazę Firestore i wdróż `firestore.rules`. Do importu z Gmaila włącz też Gmail API w tym samym projekcie Google Cloud.
5. Uruchom aplikację i otwórz http://localhost:3000:
   ```bash
   npm run dev
   ```

## Prywatność i ograniczenia

- To osobisty projekt do użytku lokalnego. Większość endpointów serwera nie wymaga logowania, dlatego serwer domyślnie nasłuchuje tylko na `127.0.0.1`. Nie udostępniaj go w tej postaci w sieci ani w internecie.
- CV, oferty i treść importowanych z Gmaila alertów o pracy są wysyłane do skonfigurowanego dostawcy AI (Google Gemini lub OpenAI). Profil i historia aplikacji są zapisywane w Twoim projekcie Firebase. Sprawdź warunki przetwarzania danych u dostawców i pomiń zbędne dane osobowe.
- Portale często zmieniają strony, więc niektóre źródła mogą przestać działać. Przed pobieraniem danych sprawdź regulamin danego serwisu.
- Ocena dopasowania to szacunek AI, a nie decyzja rekrutacyjna.
