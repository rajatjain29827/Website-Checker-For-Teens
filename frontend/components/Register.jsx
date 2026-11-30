function Register() {
    function handleRegister(e) {
        e.preventDefault()

        const form = e.target
        console.log(form.uname.value)
    }

    return (
        <main className="flex w-full flex-1 flex-col items-center justify-center px-4 py-8">
            <form onSubmit={handleRegister} className="flex w-full max-w-md flex-col gap-4">
                <div className="flex flex-col gap-1">
                    <label htmlFor="uname" className="text-sm text-blue-300">Username</label>
                    <input
                        id="uname"
                        name="uname"
                        type="text"
                        autoComplete="username"
                        required
                        className="w-full rounded-xl border border-gray-700 bg-gray-900 p-3 text-base text-white focus:border-blue-500 focus:outline-none"
                    />
                </div>

                <div className="flex flex-col gap-1">
                    <label htmlFor="password" className="text-sm text-blue-300">Password</label>
                    <input
                        id="password"
                        name="password"
                        type="password"
                        autoComplete="new-password"
                        required
                        className="w-full rounded-xl border border-gray-700 bg-gray-900 p-3 text-base text-white focus:border-blue-500 focus:outline-none"
                    />
                </div>

                <div className="flex flex-col gap-1">
                    <label htmlFor="repeatPassword" className="text-sm text-blue-300">Repeat password</label>
                    <input
                        id="repeatPassword"
                        name="repeatPassword"
                        type="password"
                        autoComplete="new-password"
                        required
                        className="w-full rounded-xl border border-gray-700 bg-gray-900 p-3 text-base text-white focus:border-blue-500 focus:outline-none"
                    />
                </div>

                <button
                    type="submit"
                    className="h-12 w-full rounded-2xl bg-gray-900 text-amber-50 transition-colors hover:bg-gray-950"
                >
                    Submit
                </button>
            </form>
        </main>
    )
}

export default Register
