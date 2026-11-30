function NavBar() {
    return (
        <nav className="sticky top-0 z-50 w-full rounded-b-2xl bg-gray-900 shadow-lg shadow-gray-900/60 md:rounded-b-full">
            <div className="flex flex-col items-center justify-center px-3 py-2.5 text-center md:px-4 md:py-4">
                <span className="text-xl font-bold leading-tight text-amber-50 sm:text-2xl md:text-4xl lg:text-5xl">
                    AI Chats Checker
                </span>
                <span className="mt-1 block max-w-2xl px-2 text-xs text-emerald-200 sm:text-sm md:mt-2 md:text-base">
                    We visit the website, so you don't deal with the mess on the internet
                </span>
            </div>
        </nav>
    )
}

export default NavBar
