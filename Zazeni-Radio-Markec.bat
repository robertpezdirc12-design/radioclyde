@echo off
rem ============================================================================
rem  RADIO MARKEC -- zagon postaje z enim dvoklikom
rem  1) po potrebi zažene Docker Desktop
rem  2) vklopi postajo (radio + strežnik)
rem  3) počaka, da je vmesnik pripravljen
rem  4) odpre predvajalnik IN studio v brskalniku
rem ============================================================================
chcp 65001 >nul
title Radio Markec -- zagon postaje
setlocal enabledelayedexpansion
set "REPO=%~dp0"

echo.
echo  =========================================
echo    RADIO MARKEC -- zaganjam postajo
echo  =========================================
echo.

rem --- 1. Docker Desktop mora teči -------------------------------------
docker info >nul 2>&1
if errorlevel 1 (
  echo  [1/4] Docker se ne izvaja -- zaganjam Docker Desktop ...
  start "" "C:\Program Files\Docker\Docker\Docker Desktop.exe"
  echo        Počakam, da se pogon zbudi ^(do 3 minute^) ...
  set /a TRIES=0
  :WAITDOCKER
  ping -n 6 127.0.0.1 >nul
  docker info >nul 2>&1
  if errorlevel 1 (
    set /a TRIES+=1
    if !TRIES! LSS 36 goto WAITDOCKER
    echo  [NAPAKA] Docker se ni zagnal v 3 minutah.
    echo           Poskusite: zaprite to okno, ročno zaženite Docker Desktop
    echo           in nato znova dvokliknite "Radio Markec".
    pause
    exit /b 1
  )
) else (
  echo  [1/4] Docker že teče.
)

rem --- 2. Zagon postaje -------------------------------------------------
echo  [2/4] Zaganjam postajo ^(radio + strežnik^) ...
docker compose -f "%REPO%deploy\windows\compose.yml" up -d >nul 2>&1
if errorlevel 1 (
  echo  [NAPAKA] Zagon kontejnerjev ni uspel.
  pause
  exit /b 1
)

rem --- 3. Počakam, da je vmesnik pripravljen ----------------------------
echo  [3/4] Počakam, da se vmesnik pripravi ...
set /a TRIES=0
:WAITWEB
ping -n 3 127.0.0.1 >nul
curl -s -o nul -w "%%{http_code}" http://localhost:3000/ 2>nul | findstr "200" >nul
if errorlevel 1 (
  set /a TRIES+=1
  if !TRIES! LSS 45 goto WAITWEB
  echo  [OPOZORILO] Vmesnik se ni odzval v 90 sekundah -- odpiram ga vseeno.
)

rem --- 4. Odprem oba vmesnika ------------------------------------------
echo  [4/4] Odpiram predvajalnik in studio v brskalniku ...
start "" "http://localhost:3000"
ping -n 3 127.0.0.1 >nul
start "" "http://admin:admin@localhost:3000/studio/"

echo.
echo  KONČANO -- Radio Markec teče.
echo    Predvajalnik:  http://localhost:3000
echo    Studio:        http://localhost:3000/studio/
echo                   ^(če vpraša: uporabnik admin, geslo admin^)
echo.
ping -n 7 127.0.0.1 >nul
exit /b 0