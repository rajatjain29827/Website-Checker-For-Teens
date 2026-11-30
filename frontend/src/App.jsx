import { Route, Routes } from 'react-router-dom'
import './App.css'
import SubmitLink from '../components/SubmitLink'
import NavBar from '../components/NavBar'
import Login from '../components/Login'
import Register from '../components/Register'
import TrustedContacts from '../components/TrustedContacts'

function App() {
  return (
    <>
      <NavBar />

      <Routes>
        <Route path="/" element={<SubmitLink />} />
        <Route path="/api" element={<Login />} />
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="/trustedContacts" element={<TrustedContacts />} />
      </Routes>
    </>
  )
}

export default App
