-- Google Chrome beside Herdr, for the side-browser mod.
--   open <url>   a new Chrome window on the right half of the screen Herdr is on; prints its id
--   alive <id>   true while that window is open
--   focus <id>   brings it to the front
--   close <id>   closes it
-- Only "open" starts Chrome; the others leave a Chrome that isn't running alone.
use framework "AppKit"
use scripting additions

on run argv
	set what to item 1 of argv
	set arg to item 2 of argv
	if what is "open" then return openBeside(arg)
	if application "Google Chrome" is not running then return false
	set wid to arg as integer
	tell application "Google Chrome"
		if not (exists window id wid) then return false
		if what is "alive" then return true
		if what is "focus" then
			set index of window id wid to 1
			activate
		else if what is "close" then
			close window id wid
		end if
	end tell
	return true
end run

on openBeside(theUrl)
	-- Herdr has just taken the left half of the screen with the keyboard, so mainScreen is its.
	set vf to (current application's NSScreen's mainScreen()'s visibleFrame()) as list
	set pf to ((current application's NSScreen's screens()'s objectAtIndex:0)'s frame()) as list
	-- An NSRect comes back as {{x, y}, {width, height}}.
	set {{vx, vy}, {vw, vh}} to vf
	set ph to item 2 of item 2 of pf
	set half to round (vw / 2) rounding down
	-- Chrome counts from the top left of the first screen; AppKit from its bottom left.
	set b to {(vx + vw - half) as integer, (ph - (vy + vh)) as integer, (vx + vw) as integer, (ph - vy) as integer}
	tell application "Google Chrome"
		set w to make new window
		set URL of active tab of w to theUrl
		set bounds of w to b
		activate
		return id of w
	end tell
end openBeside
